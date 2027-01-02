import {
  Camera,
  Cloud,
  Cpu,
  Globe,
  HardDrive,
  HelpCircle,
  Monitor,
  Network,
  Phone,
  Printer,
  Router,
  Server,
  Shield,
  Wifi,
  type LucideIcon,
} from 'lucide-react';
import type { DiscoveredAssetType } from '../networkAssets/assetTypes';

// Per-type icon for the network asset header. Kept in its own module, so that
// `networkAssets/assetTypes` needs no icons.
export const assetTypeIcons: Record<DiscoveredAssetType, LucideIcon> = {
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
  website: Globe,
  service: Cloud,
  unknown: HelpCircle,
};

export function assetTypeIcon(type: DiscoveredAssetType): LucideIcon {
  return assetTypeIcons[type] ?? HelpCircle;
}
