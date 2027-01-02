import type { Device } from '../devices/deviceTypes';

/**
 * Whether what a device's menu has just read makes the list around it out of date: the device
 * is gone, or its name, organization or removal changed since the menu read it before.
 */
export function deviceRowChanged(device: Device | null, before?: Device): boolean {
  if (!device) return true;
  if (!before) return false;
  const removed = (read: Device) => read.status === 'decommissioned';
  return device.displayName !== before.displayName || device.hostname !== before.hostname
    || device.orgId !== before.orgId || removed(device) !== removed(before);
}
