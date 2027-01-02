import { usePermissions } from '@/lib/permissions';
import { EntityLink } from '../shared/EntityLink';

/** The name of a device: a link for a person who may open devices, else the name. */
export function DeviceNameLink({ id, name, tone, className }: { id: string; name: string; tone?: 'muted'; className?: string }) {
  return usePermissions().can('devices', 'read')
    ? <EntityLink kind="device" id={id} name={name} tone={tone} className={className} />
    : <span className={className}>{name}</span>;
}
