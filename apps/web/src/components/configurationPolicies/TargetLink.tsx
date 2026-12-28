import type { JSX } from 'react';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { cn } from '@/lib/utils';
import { deviceGroupDevicesHref } from '../devices/list/devicesHref';
import { ENTITY_LINK_CLASS, EntityLink } from '../shared/EntityLink';
import type { ConfigPolicyTargetLevel } from './appliesToSummary';

/** A device group by name. A group has no page: the link opens the Devices list filtered to it. */
export function DeviceGroupLink({ id, name, className }: { id: string; name: string; className?: string }): JSX.Element {
  return (
    <a
      href={deviceGroupDevicesHref(id)}
      onClick={(event) => claimSamePageHashClick(event)}
      className={cn(ENTITY_LINK_CLASS, className)}
      data-testid="device-group-link"
    >
      <span className="min-w-0 truncate">{name}</span>
    </a>
  );
}

const RECORD_KIND = { organization: 'org', site: 'site', device: 'device' } as const;

/** What a policy applies to, by name, and a link to it. All organizations are no record of their own. */
export function TargetLink({ level, id, name }: { level: ConfigPolicyTargetLevel; id: string; name: string }): JSX.Element {
  if (level === 'partner') return <>{name}</>;
  if (level === 'device_group') return <DeviceGroupLink id={id} name={name} />;
  return <EntityLink kind={RECORD_KIND[level]} id={id} name={name} />;
}
