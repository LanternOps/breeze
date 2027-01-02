/**
 * Backup SLA breach alerts (#13895), written through the shared alert machinery
 * (`createAlert`: cooldown, dedupe on an open alert, notifications, automations),
 * never a bare insert into `alerts` (#5241).
 *
 * The SLA worker marks a breach event `details.alertPending` when its config has
 * "Alert on breach" on. `raisePendingSlaAlerts` turns the marked events into ONE
 * alert per device, because a late backup breaks the RPO and the schedule at the
 * same time, and more than one config can target a device. The mark is removed
 * only when an alert covers the event. A maintenance window, the cooldown or a
 * failure leaves it, and the next pass tries again while the breach is open.
 * Events from before this shipped carry no mark, so an upgrade sends nothing.
 *
 * An event that waits for a first seed (`notification_held`) is skipped until the
 * seed monitor releases it.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { alertRules, alertTemplates, alerts, backupSlaConfigs, backupSlaEvents, devices } from '../db/schema';
import { createAlert, resolveAlert, RESOLVABLE_ALERT_STATUSES } from './alertService';
import { insertBuiltInAlertRule } from './builtInAlertRules';
import { backupTargetableDeviceCondition, checkDeviceMaintenanceWindow } from './featureConfigResolver';
import { captureException } from './sentry';

const { db } = dbModule;

export const BACKUP_SLA_ALERT_SOURCE = 'backup-sla';
export const BACKUP_SLA_RULE_NAME = 'Backup SLA breach';
/** Alerts per pass; the rest follow on the next one. Also the devices read at a time. */
const BATCH = 500;

const BREACH_TEXT: Record<string, string> = {
  rpo_breach: 'no backup within the RPO target',
  rto_breach: 'the estimated restore time is over the RTO target',
  missed_backup: 'the scheduled backup did not run',
};

/** Runs in place when the caller already holds a system context (one connection, not two). */
async function runWithSystemDbAccess<T>(fn: () => Promise<T>): Promise<T> {
  if (dbModule.getCurrentDbAccessContext()?.scope === 'system') return fn();
  return dbModule.runOutsideDbContext(() => dbModule.withSystemDbAccessContext(fn));
}

async function ensureTemplate(): Promise<string> {
  const [existing] = await db
    .select({ id: alertTemplates.id })
    .from(alertTemplates)
    .where(and(isNull(alertTemplates.orgId), isNull(alertTemplates.partnerId), eq(alertTemplates.name, BACKUP_SLA_RULE_NAME)))
    .orderBy(asc(alertTemplates.createdAt))
    .limit(1);
  if (existing) return existing.id;
  const [created] = await db
    .insert(alertTemplates)
    .values({
      orgId: null,
      partnerId: null,
      name: BACKUP_SLA_RULE_NAME,
      description: `Auto-generated template for ${BACKUP_SLA_RULE_NAME}`,
      category: 'backup',
      conditions: { source: BACKUP_SLA_ALERT_SOURCE },
      severity: 'high',
      titleTemplate: 'Backup SLA breach on {{hostname}}',
      messageTemplate: 'A backup SLA is not met on {{hostname}}.',
      autoResolve: false,
      isBuiltIn: true,
      cooldownMinutes: 60,
    })
    .returning({ id: alertTemplates.id });
  if (!created) throw new Error(`[backupSlaAlerts] failed to create template "${BACKUP_SLA_RULE_NAME}"`);
  return created.id;
}

/** Exported for the uniqueness test; raisePendingSlaAlerts calls it itself. */
export async function ensureBackupSlaRule(orgId: string): Promise<string> {
  const [existing] = await db
    .select({ id: alertRules.id })
    .from(alertRules)
    .where(and(eq(alertRules.orgId, orgId), eq(alertRules.name, BACKUP_SLA_RULE_NAME), isNull(alertRules.retiredAt)))
    .limit(1);
  if (existing) return existing.id;
  return insertBuiltInAlertRule({
    orgId,
    templateId: await ensureTemplate(),
    name: BACKUP_SLA_RULE_NAME,
    overrideSettings: { source: BACKUP_SLA_ALERT_SOURCE },
  });
}

type PendingBreach = { id: string; orgId: string; deviceId: string; hostname: string; eventType: string; configName: string };

function breachMessage(hostname: string, breaches: PendingBreach[]): string {
  const byConfig = new Map<string, string[]>();
  for (const breach of breaches) {
    const texts = byConfig.get(breach.configName) ?? [];
    const text = BREACH_TEXT[breach.eventType] ?? breach.eventType;
    if (!texts.includes(text)) texts.push(text);
    byConfig.set(breach.configName, texts);
  }
  const parts = [...byConfig].map(([name, texts]) => `${name}: ${texts.join('; ')}.`);
  return `A backup SLA is not met on ${hostname}. ${parts.join(' ')}`;
}

/** One device's marked breaches. Returns whether an alert was raised. */
async function raiseForDevice(breaches: PendingBreach[]): Promise<boolean> {
  const { deviceId, orgId, hostname } = breaches[0]!;
  const maintenance = await checkDeviceMaintenanceWindow(deviceId);
  if (maintenance.active && maintenance.suppressAlerts) return false;

  const ruleId = await ensureBackupSlaRule(orgId);
  const alertId = await createAlert({
    ruleId,
    deviceId,
    orgId,
    severity: 'high',
    title: `Backup SLA breach on ${hostname}`,
    message: breachMessage(hostname, breaches),
    context: {
      source: BACKUP_SLA_ALERT_SOURCE,
      slaEventIds: breaches.map((breach) => breach.id),
      breachTypes: [...new Set(breaches.map((breach) => breach.eventType))],
    },
  });
  if (!alertId) {
    // Either an open alert already covers the device, or the cooldown, a
    // switched-off rule or flapping held it back: only the first is done.
    const [open] = await db
      .select({ id: alerts.id })
      .from(alerts)
      .where(and(
        eq(alerts.ruleId, ruleId),
        eq(alerts.deviceId, deviceId),
        inArray(alerts.status, ['active', 'acknowledged', 'suppressed']),
      ))
      .limit(1);
    if (!open) return false;
  }
  await db
    .update(backupSlaEvents)
    .set({ details: sql`${backupSlaEvents.details} - 'alertPending'` })
    .where(inArray(backupSlaEvents.id, breaches.map((breach) => breach.id)));
  return alertId !== null;
}

/** The breaches that wait for an alert, joined to what the alert needs. */
const isPending = () => and(
  isNull(backupSlaEvents.resolvedAt),
  eq(backupSlaEvents.notificationHeld, false),
  sql`${backupSlaEvents.details} @> '{"alertPending":true}'::jsonb`,
  eq(backupSlaConfigs.isActive, true),
  eq(backupSlaConfigs.alertOnBreach, true),
  // A device that is not backed up any more: its breach is about to be resolved.
  backupTargetableDeviceCondition(),
  // Not a failure to retry: the organization switched the rule off.
  sql`NOT EXISTS (
    SELECT 1 FROM ${alertRules}
    WHERE ${alertRules.orgId} = ${backupSlaEvents.orgId}
      AND ${alertRules.name} = ${BACKUP_SLA_RULE_NAME}
      AND ${alertRules.retiredAt} IS NULL
      AND NOT ${alertRules.isActive}
  )`,
);
// A device that moves takes its events along, but the config stays with the
// organization before: that one's name must not reach the new one's alert.
const ownConfig = () => and(
  eq(backupSlaConfigs.id, backupSlaEvents.slaConfigId),
  eq(backupSlaConfigs.orgId, backupSlaEvents.orgId),
);
const ownDevice = () => and(eq(devices.id, backupSlaEvents.deviceId), eq(devices.orgId, backupSlaEvents.orgId));

/** The breaches of the next `limit` devices after `after`, in the order of the device id. */
async function pendingAfter(after: string | null, limit: number): Promise<Map<string, PendingBreach[]>> {
  const pending = await runWithSystemDbAccess(async () => {
    const next = await db
      .selectDistinct({ id: devices.id })
      .from(backupSlaEvents)
      .innerJoin(backupSlaConfigs, ownConfig())
      .innerJoin(devices, ownDevice())
      .where(and(isPending(), after ? gt(devices.id, after) : undefined))
      .orderBy(asc(devices.id))
      .limit(limit);
    if (next.length === 0) return [];
    return db
      .select({
        id: backupSlaEvents.id,
        orgId: backupSlaEvents.orgId,
        deviceId: devices.id,
        hostname: devices.hostname,
        eventType: backupSlaEvents.eventType,
        configName: backupSlaConfigs.name,
      })
      .from(backupSlaEvents)
      .innerJoin(backupSlaConfigs, ownConfig())
      .innerJoin(devices, ownDevice())
      .where(and(isPending(), inArray(devices.id, next.map((device) => device.id))))
      .orderBy(asc(devices.id), asc(backupSlaEvents.detectedAt), asc(backupSlaEvents.id));
  });
  const byDevice = new Map<string, PendingBreach[]>();
  for (const breach of pending) {
    byDevice.set(breach.deviceId, [...(byDevice.get(breach.deviceId) ?? []), breach]);
  }
  return byDevice;
}

/**
 * Raises the alerts of the breaches that wait for one, at most `batch` of them.
 * Returns how many it raised. A device that is held back (maintenance, cooldown,
 * a failure) does not count, so held ones never keep others from being looked at.
 */
export async function raisePendingSlaAlerts(batch = BATCH): Promise<number> {
  let raised = 0;
  let after: string | null = null;
  while (raised < batch) {
    const byDevice: Map<string, PendingBreach[]> = await pendingAfter(after, batch);
    if (byDevice.size === 0) break;
    for (const [deviceId, breaches] of byDevice) {
      after = deviceId;
      // A context (and so a transaction) per device: one failure must not undo the rest.
      try {
        if (await runWithSystemDbAccess(() => raiseForDevice(breaches))) raised++;
      } catch (error) {
        console.error(`[backupSlaAlerts] failed to raise the SLA alert for device ${deviceId}:`, error);
        captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
          errorId: 'backup-sla-alert-failed',
          deviceId,
        });
      }
      if (raised >= batch) break;
    }
  }
  return raised;
}

/**
 * Resolves the open alerts of devices that have no open breach left: it is backed
 * up again, it is no target any more, or the policy was switched off or deleted. Same status rule as
 * `resolveClearedRebootPendingAlerts`: an indefinite suppression stays.
 */
export async function resolveClearedSlaAlerts(): Promise<number> {
  const cleared = await runWithSystemDbAccess(() => db
    .select({ id: alerts.id })
    .from(alerts)
    .innerJoin(alertRules, eq(alertRules.id, alerts.ruleId))
    .where(and(
      eq(alertRules.name, BACKUP_SLA_RULE_NAME),
      sql`${alerts.context}->>'source' = ${BACKUP_SLA_ALERT_SOURCE}`,
      inArray(alerts.status, [...RESOLVABLE_ALERT_STATUSES]),
      or(ne(alerts.status, 'suppressed'), isNotNull(alerts.suppressedUntil)),
      sql`NOT EXISTS (
        SELECT 1 FROM ${backupSlaEvents}
        WHERE ${backupSlaEvents.deviceId} = ${alerts.deviceId}
          AND ${backupSlaEvents.orgId} = ${alerts.orgId}
          AND ${backupSlaEvents.resolvedAt} IS NULL
      )`,
    ))
    .orderBy(alerts.createdAt)
    .limit(BATCH));

  let resolved = 0;
  for (const { id } of cleared) {
    try {
      if (await runWithSystemDbAccess(() =>
        resolveAlert(id, 'Auto-resolved: no backup SLA breach is open for this device any more', undefined, false, 'condition_cleared'))) resolved++;
    } catch (error) {
      console.error(`[backupSlaAlerts] failed to resolve cleared SLA alert ${id}:`, error);
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        errorId: 'backup-sla-alert-resolve-failed',
        alertId: id,
      });
    }
  }
  return resolved;
}
