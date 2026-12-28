/**
 * Display labels of device values that the Devices list cells and the list's
 * CSV export both write (web list and `POST /devices/query/export`), so the
 * two cannot drift. Imports types only.
 */
import type { VpnPresence, VpnProvider } from '../types';
import type { DeviceRole } from '../validators/deviceRoles';

/** A device role, and the non-billable asset types `website` and `service` the Type column also shows. */
export const DEVICE_ROLE_LABELS: Readonly<Record<DeviceRole | 'website' | 'service', string>> = {
  workstation: 'Workstation',
  server: 'Server',
  printer: 'Printer',
  router: 'Router',
  switch: 'Switch',
  firewall: 'Firewall',
  access_point: 'Access Point',
  phone: 'Phone',
  iot: 'IoT',
  camera: 'Camera',
  nas: 'NAS',
  unknown: 'Unknown',
  website: 'Website',
  service: 'Service',
};

/** A role's or asset type's label; an id with none is written as it is. */
export function deviceRoleLabel(role: string): string {
  return Object.prototype.hasOwnProperty.call(DEVICE_ROLE_LABELS, role)
    ? DEVICE_ROLE_LABELS[role as keyof typeof DEVICE_ROLE_LABELS]
    : role;
}

export const VPN_PROVIDER_LABELS: Readonly<Record<VpnProvider, string>> = {
  wireguard: 'WireGuard',
  tailscale: 'Tailscale',
  netbird: 'NetBird',
  zerotier: 'ZeroTier',
  openvpn: 'OpenVPN',
  'cloudflare-warp': 'Cloudflare WARP',
  // Enterprise VPN / SSE clients (#8763).
  zscaler: 'Zscaler',
  globalprotect: 'GlobalProtect',
  'cisco-secure-client': 'Cisco Secure Client',
  forticlient: 'FortiClient',
  netskope: 'Netskope',
  generic: 'VPN',
};

/** A provider's label; an unknown provider id is the generic `VPN`. */
export function vpnProviderLabel(provider: string): string {
  return Object.prototype.hasOwnProperty.call(VPN_PROVIDER_LABELS, provider)
    ? VPN_PROVIDER_LABELS[provider as VpnProvider]
    : VPN_PROVIDER_LABELS.generic;
}

function dedupeVpns<T extends Pick<VpnPresence, 'provider' | 'interfaceName'>>(vpns: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const vpn of vpns) {
    const key = `${vpn.provider}:${vpn.interfaceName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(vpn);
  }
  return result.sort((a, b) => vpnProviderLabel(a.provider).localeCompare(vpnProviderLabel(b.provider)));
}

/** Active VPNs only, deduped by provider and interface, sorted by provider label. */
export function orderedActiveVpns<T extends Pick<VpnPresence, 'provider' | 'interfaceName' | 'active'>>(
  vpns: readonly T[] | null | undefined,
): T[] {
  if (!vpns || vpns.length === 0) return [];
  return dedupeVpns(vpns.filter((vpn) => vpn.active));
}

/**
 * Every reported VPN: connected first, then the ones whose client runs with no
 * tunnel up (#2139), each group deduped by provider and interface and sorted by
 * provider label.
 */
export function orderedVpns<T extends Pick<VpnPresence, 'provider' | 'interfaceName' | 'active'>>(
  vpns: readonly T[] | null | undefined,
): T[] {
  if (!vpns || vpns.length === 0) return [];
  return [...orderedActiveVpns(vpns), ...dedupeVpns(vpns.filter((vpn) => !vpn.active))];
}
