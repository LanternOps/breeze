import type { ComponentType } from 'react';
import { i18n } from './i18n';
import { deviceRoleLabel, type DeviceRole as SharedDeviceRole } from '@breeze/shared';
import {
  Monitor,
  Server,
  Printer,
  Router,
  Network,
  Shield,
  Wifi,
  Phone,
  Cpu,
  Camera,
  HardDrive,
  HelpCircle,
  Globe,
  Cloud,
} from 'lucide-react';

export const DEVICE_ROLES = [
  'workstation', 'server', 'printer', 'router', 'switch',
  'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown'
] as const;

export type DeviceRole = typeof DEVICE_ROLES[number];
type _RolesMatch = [DeviceRole] extends [SharedDeviceRole]
  ? ([SharedDeviceRole] extends [DeviceRole] ? true : never)
  : never;
const _rolesMatch: _RolesMatch = true;

/** Roles a contract line may bill (#3205). `unknown` is a classification gap, not a rate. */
export const BILLABLE_DEVICE_ROLES = DEVICE_ROLES.filter(
  (r): r is Exclude<DeviceRole, 'unknown'> => r !== 'unknown',
);

export type DeviceRoleSource = 'auto' | 'manual' | 'discovery';

// Labels live in `@breeze/shared` (DEVICE_ROLE_LABELS) so the server CSV
// export writes the label the list shows. #5213 W03: 'website'/'service' are
// valid discovery asset types (an IP-less manual asset whose identity is a URL)
// but are deliberately NOT billable device roles — DEVICE_ROLES above governs
// contract_lines_device_roles_chk. DeviceList's unified Type column calls these
// lookups on the raw discovery `assetType` for every device class, so a
// non-billable asset type still needs a real label/icon instead of the raw enum
// literal — a separate, additive lookup, never a change to the billing tuple.
const ROLE_ICONS: Record<DeviceRole | 'website' | 'service', ComponentType<{ className?: string }>> = {
  workstation: Monitor,
  server: Server,
  printer: Printer,
  router: Router,
  switch: Network,
  firewall: Shield,
  access_point: Wifi,
  phone: Phone,
  iot: Cpu,
  camera: Camera,
  nas: HardDrive,
  unknown: HelpCircle,
  website: Globe,
  service: Cloud,
};

/** The role in the language of the person; call it while rendering, not when a module loads. */
export function getDeviceRoleLabel(role: string): string {
  const label = deviceRoleLabel(role);
  return i18n.t(/* i18n-dynamic */ `devices:deviceList.roles.${role}`, { defaultValue: label });
}

export function getDeviceRoleIcon(role: string): ComponentType<{ className?: string }> {
  return Object.prototype.hasOwnProperty.call(ROLE_ICONS, role)
    ? ROLE_ICONS[role as keyof typeof ROLE_ICONS]
    : HelpCircle;
}

export function getDeviceRoleSourceLabel(source: string): string {
  return ['auto', 'manual', 'discovery'].includes(source)
    ? i18n.t(/* i18n-dynamic */ `devices:recordWords.roleSource.${source}`)
    : source;
}

export function getDeviceRoleSourceColor(source: string): string {
  switch (source) {
    case 'auto': return 'bg-blue-500/20 text-blue-700 border-blue-500/40';
    case 'manual': return 'bg-purple-500/20 text-purple-700 border-purple-500/40';
    case 'discovery': return 'bg-teal-500/20 text-teal-700 border-teal-500/40';
    default: return 'bg-muted/40 text-muted-foreground border-muted';
  }
}
