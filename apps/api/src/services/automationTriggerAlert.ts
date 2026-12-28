/**
 * The alert an alert-triggered managed automation run is bound to.
 *
 * A managed automation (an AI agent's triage automation or a monitor's
 * compiled response) records the triggering alert's severity and rule on its
 * run row, and the executor feeds both into agent admission and patch
 * routing. Those values are read from the alert row, never from the queued
 * trigger event: the event only names the alert. The row must belong to the
 * event's device, sit in that device's current organization, and still be
 * open (active, acknowledged or suppressed). Anything else returns null and
 * the trigger is refused.
 *
 * Runs in the caller's database context (the trigger stage's system context).
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { alerts, devices } from '../db/schema';

export type TriggerAlert = {
  id: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  ruleId: string | null;
};

const OPEN_ALERT_STATUSES = ['active', 'acknowledged', 'suppressed'] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loadOpenTriggerAlert(alertId: unknown, deviceId: string): Promise<TriggerAlert | null> {
  if (typeof alertId !== 'string' || !UUID_RE.test(alertId) || !UUID_RE.test(deviceId)) return null;
  const [row] = await db
    .select({ id: alerts.id, severity: alerts.severity, ruleId: alerts.ruleId })
    .from(alerts)
    .innerJoin(devices, and(eq(devices.id, alerts.deviceId), eq(devices.orgId, alerts.orgId)))
    .where(and(
      eq(alerts.id, alertId),
      eq(alerts.deviceId, deviceId),
      inArray(alerts.status, [...OPEN_ALERT_STATUSES]),
    ))
    .limit(1);
  return row ?? null;
}
