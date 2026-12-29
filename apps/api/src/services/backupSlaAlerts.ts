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
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { alertRules, alertTemplates, alerts, backupSlaConfigs, backupSlaEvents, devices } from '../db/schema';
import { createAlert, resolveAlert, RESOLVABLE_ALERT_STATUSES } from './alertService';
import { insertBuiltInAlertRule } from './builtInAlertRules';
import { checkDeviceMaintenanceWindow } from './featureConfigResolver';
import { captureException } from './sentry';

const { db } = dbModule;

export const BACKUP_SLA_ALERT_SOURCE = 'backup-sla';
export const BACKUP_SLA_RULE_NAME = 'Backup SLA breach';
/** Per pass; the rest follow on the next one. */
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

/** Raises the alerts of the breaches that wait for one. Returns how many it raised. */
export async function raisePendingSlaAlerts(): Promise<number> {
  const pending = await runWithSystemDbAccess(() => db
    .select({
      id: backupSlaEvents.id,
      orgId: backupSlaEvents.orgId,
      deviceId: devices.id,
      hostname: devices.hostname,
      eventType: backupSlaEvents.eventType,
      configName: backupSlaConfigs.name,
    })
    .from(backupSlaEvents)
    // A device that moves takes its events along, but the config stays with the
    // organization before: that one's name must not reach the new one's alert.
    .innerJoin(backupSlaConfigs, and(
      eq(backupSlaConfigs.id, backupSlaEvents.slaConfigId),
      eq(backupSlaConfigs.orgId, backupSlaEvents.orgId),
    ))
    .innerJoin(devices, and(eq(devices.id, backupSlaEvents.deviceId), eq(devices.orgId, backupSlaEvents.orgId)))
    .where(and(
      isNull(backupSlaEvents.resolvedAt),
      eq(backupSlaEvents.notificationHeld, false),
      sql`${backupSlaEvents.details} @> '{"alertPending":true}'::jsonb`,
      eq(backupSlaConfigs.isActive, true),
      eq(backupSlaConfigs.alertOnBreach, true),
      // Left out here, so an organization that switched the rule off cannot fill the batch.
      sql`NOT EXISTS (
        SELECT 1 FROM ${alertRules}
        WHERE ${alertRules.orgId} = ${backupSlaEvents.orgId}
          AND ${alertRules.name} = ${BACKUP_SLA_RULE_NAME}
          AND ${alertRules.retiredAt} IS NULL
          AND NOT ${alertRules.isActive}
      )`,
    ))
    .orderBy(asc(backupSlaEvents.detectedAt), asc(backupSlaEvents.id))
    .limit(BATCH));

  const byDevice = new Map<string, PendingBreach[]>();
  for (const breach of pending) {
    byDevice.set(breach.deviceId, [...(byDevice.get(breach.deviceId) ?? []), breach]);
  }

  let raised = 0;
  for (const [deviceId, breaches] of byDevice) {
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
  }
  return raised;
}

/**
 * Resolves the open alerts of devices that have no open breach left, whether the
 * breach was resolved or its config was deleted. Same status rule as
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
        resolveAlert(id, 'Auto-resolved: the backup SLA is met again', undefined, false, 'condition_cleared'))) resolved++;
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
