import { eq } from 'drizzle-orm';
import { db } from '../../db';
import { devices } from '../../db/schema';
import { isInMaintenanceWindow, resolveMaintenanceConfigForDevice } from '../featureConfigResolver';

/**
 * Is the device of the alert in a maintenance window that suppresses alerts? The
 * same question the alert evaluation asks before it raises an alert. Needs a DB
 * context.
 *
 * Only a device in the alert's organization counts: a topology alert stays with its
 * site when its origin device moves, and the policies of the other organization do
 * not hold for it.
 */
export async function inSuppressingMaintenance(alert: { deviceId: string | null; orgId: string }): Promise<boolean> {
  if (alert.deviceId === null) return false;
  const [device] = await db.select({ orgId: devices.orgId }).from(devices).where(eq(devices.id, alert.deviceId)).limit(1);
  if (device?.orgId !== alert.orgId) return false;
  const settings = await resolveMaintenanceConfigForDevice(alert.deviceId);
  if (!settings) return false;
  const window = isInMaintenanceWindow(settings);
  return window.active && window.suppressAlerts;
}
