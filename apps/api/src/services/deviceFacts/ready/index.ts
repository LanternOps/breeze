/**
 * Which families this server can filter by. No database import, here or in the
 * files beside it: the field catalog reads this one.
 */
import { deviceFactFamilyOf, deviceFactField, type DeviceFactFamily, type DeviceFactField } from '@breeze/shared';
import { BASELINE_FACTS_READY } from './baseline';
import { CIS_FACTS_READY } from './cis';
import { ONEDRIVE_FACTS_READY } from './onedrive';
import { SECURITY_FACTS_READY } from './security';
import { TIME_FACTS_READY } from './time';

export const DEVICE_FACTS_READY: Readonly<Record<DeviceFactFamily, boolean>> = {
  security: SECURITY_FACTS_READY,
  onedrive: ONEDRIVE_FACTS_READY,
  time: TIME_FACTS_READY,
  baseline: BASELINE_FACTS_READY,
  cis: CIS_FACTS_READY,
};

/** The fact with this key when its family is ready. */
export function readyDeviceFactField(key: string): DeviceFactField | undefined {
  const family = deviceFactFamilyOf(key);
  return family && DEVICE_FACTS_READY[family] ? deviceFactField(key) : undefined;
}
