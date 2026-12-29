import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import { PATCH_ALERT_CATEGORY } from '@breeze/shared';
import { db } from '../../db';
import { alerts, deviceBrokenInstalls, devices, organizations } from '../../db/schema';
import { createAlert, resolveAlert } from '../alertService';
import { isAlertEligibleDeviceRow } from '../alertSweepEligibility';
import { notParkedDeviceCondition } from '../unassignedPool/selectorPredicate';
import { checkDeviceMaintenanceWindow } from '../featureConfigResolver';
import { ensurePatchAlertRule, runWithSystemDbAccess, type PatchAlertTemplateConfig } from '../patchAlerts';
import { captureException } from '../sentry';
import { providerKeyString } from './providerKey';

/**
 * "App missing after update" (#14129, plan W2a Task 6, spec §7.5): one alert per device and package
 * (`subjectKey` = the provider key), high severity, raised for an open broken-install record and
 * resolved when the record closes. A record opened already `restored` raises nothing.
 *
 * A maintenance window that suppresses alerts DELAYS this alert, never drops it: the record's
 * `alert_deferred_until` is set to the window's end (an hour when the window has none), and the
 * broken-install sweep raises it then if the record is still open. (The patch job failure alert is
 * dropped inside such a window; this one is not.)
 *
 * Built like the other patch alerts (`patchAlerts.ts`): a global template, a built-in org rule, and
 * `createAlert`, run in system scope after the result's transaction has committed. Never throws.
 */

export const APP_MISSING_TEMPLATE_NAME = 'App missing after update';
export const APP_MISSING_ALERT_SOURCE = 'patch-outcome';

/** How long a suppressing window with no known end defers the alert; also the retry after a failure. */
export const APP_MISSING_DEFER_MS = 60 * 60 * 1000;

/** The most deferred alerts one sweep raises, and the most stale ones it resolves. */
const DEFERRED_BATCH = 500;

/** Alert statuses that mean the alert is still open (`alertService.createAlert` dedupes on these). */
const OPEN_ALERT_STATUSES: Array<'active' | 'acknowledged' | 'suppressed'> = ['active', 'acknowledged', 'suppressed'];

const APP_MISSING_TEMPLATE: PatchAlertTemplateConfig = {
  name: APP_MISSING_TEMPLATE_NAME,
  severity: 'high',
  // One alert per device and package already, so the cooldown is the shortest that works: a second
  // break after a repair must not be hidden. Not 0: resolving an alert sets a Redis cooldown of
  // cooldownMinutes × 60 s, and Redis refuses a zero expiry, which fails the resolve.
  cooldownMinutes: 1,
  conditions: { source: APP_MISSING_ALERT_SOURCE },
  titleTemplate: '{{packageId}} is missing after an update on {{hostname}}',
  messageTemplate: '{{packageId}} was gone after Breeze updated it to {{failedVersion}}.',
};

export type AppMissingAlertResult = 'raised' | 'deferred' | 'skipped';

const RESTORE_TEXT: Record<string, string> = {
  failed: 'Breeze tried to put the previous version back and could not.',
  not_attempted: 'Breeze did not try to put the previous version back.',
};

export async function emitAppMissingAlert(input: { recordId: string }): Promise<AppMissingAlertResult> {
  const { recordId } = input;
  try {
    return await runWithSystemDbAccess(async () => {
      const [rec] = await db
        .select({
          id: deviceBrokenInstalls.id,
          orgId: deviceBrokenInstalls.orgId,
          deviceId: deviceBrokenInstalls.deviceId,
          source: deviceBrokenInstalls.source,
          packageId: deviceBrokenInstalls.packageId,
          status: deviceBrokenInstalls.status,
          fromVersion: deviceBrokenInstalls.fromVersion,
          failedVersion: deviceBrokenInstalls.failedVersion,
          restoreResult: deviceBrokenInstalls.restoreResult,
          alertId: deviceBrokenInstalls.alertId,
          hostname: devices.hostname,
          isEphemeral: devices.isEphemeral,
          orgStatus: organizations.status,
          orgType: organizations.type,
        })
        .from(deviceBrokenInstalls)
        .leftJoin(devices, eq(devices.id, deviceBrokenInstalls.deviceId))
        .leftJoin(organizations, eq(organizations.id, devices.orgId))
        .where(eq(deviceBrokenInstalls.id, recordId))
        .limit(1);
      if (!rec || rec.status !== 'open' || rec.alertId) return 'skipped';
      // Alerts are raised only for devices alert evaluation runs on: not one parked in its partner's
      // holding org, a Quick Support device, or one in an org that is not active. The record stays
      // open and is tried again later, so the alert comes once the device is managed again.
      if (!isAlertEligibleDeviceRow(rec)) {
        await db
          .update(deviceBrokenInstalls)
          .set({ alertDeferredUntil: new Date(Date.now() + APP_MISSING_DEFER_MS) })
          .where(and(eq(deviceBrokenInstalls.id, recordId), eq(deviceBrokenInstalls.status, 'open'), isNull(deviceBrokenInstalls.alertId)));
        return 'skipped';
      }

      const window = await checkDeviceMaintenanceWindow(rec.deviceId);
      if (window.active && window.suppressAlerts) {
        const until = window.windowEndsAt ?? new Date(Date.now() + APP_MISSING_DEFER_MS);
        await db
          .update(deviceBrokenInstalls)
          .set({ alertDeferredUntil: until })
          .where(and(eq(deviceBrokenInstalls.id, recordId), eq(deviceBrokenInstalls.status, 'open'), isNull(deviceBrokenInstalls.alertId)));
        return 'deferred';
      }

      const label = rec.hostname ?? rec.deviceId;
      const failed = rec.failedVersion ?? 'a new version';
      const previous = rec.fromVersion ? ` (was ${rec.fromVersion})` : '';
      const ruleId = await ensurePatchAlertRule(rec.orgId, APP_MISSING_TEMPLATE_NAME, APP_MISSING_TEMPLATE);
      const alertId = await createAlert({
        ruleId,
        deviceId: rec.deviceId,
        orgId: rec.orgId,
        severity: 'high',
        // Package id and versions are pattern-validated before storage; nothing here is device text
        // except the hostname every device alert carries.
        title: `${rec.packageId} is missing after an update to ${failed} on ${label}`,
        message: `${rec.packageId} was gone after Breeze updated it to ${failed}${previous}. `
          + (RESTORE_TEXT[rec.restoreResult ?? 'not_attempted'] ?? RESTORE_TEXT.not_attempted!),
        subjectKey: providerKeyString({ provider: rec.source, packageId: rec.packageId }),
        context: {
          source: APP_MISSING_ALERT_SOURCE,
          category: PATCH_ALERT_CATEGORY,
          brokenInstallId: rec.id,
          provider: rec.source,
          packageId: rec.packageId,
          fromVersion: rec.fromVersion,
          failedVersion: rec.failedVersion,
          restoreResult: rec.restoreResult,
        },
      });
      // No new alert. An open alert for this device and package already (an earlier record whose
      // resolve failed) becomes this record's, so it resolves when this record closes. Otherwise
      // (cooldown, flapping, a deactivated rule) the sweep tries again in an hour.
      const subjectKey = providerKeyString({ provider: rec.source, packageId: rec.packageId });
      const existingId = alertId ?? (await db
        .select({ id: alerts.id })
        .from(alerts)
        .where(and(
          eq(alerts.ruleId, ruleId),
          eq(alerts.deviceId, rec.deviceId),
          eq(alerts.subjectKey, subjectKey),
          inArray(alerts.status, OPEN_ALERT_STATUSES),
        ))
        .limit(1))[0]?.id;
      if (!existingId) {
        console.warn(`[patchOutcomes] app-missing alert not raised (cooldown, flapping or rule off); retrying later (record=${recordId})`);
        await db
          .update(deviceBrokenInstalls)
          .set({ alertDeferredUntil: new Date(Date.now() + APP_MISSING_DEFER_MS) })
          .where(and(eq(deviceBrokenInstalls.id, recordId), eq(deviceBrokenInstalls.status, 'open'), isNull(deviceBrokenInstalls.alertId)));
        return 'skipped';
      }
      if (!alertId) {
        const linked = await db
          .update(deviceBrokenInstalls)
          .set({ alertId: existingId, alertDeferredUntil: null })
          .where(and(eq(deviceBrokenInstalls.id, recordId), eq(deviceBrokenInstalls.status, 'open')))
          .returning({ id: deviceBrokenInstalls.id });
        return linked.length > 0 ? 'raised' : 'skipped';
      }

      const linked = await db
        .update(deviceBrokenInstalls)
        .set({ alertId, alertDeferredUntil: null })
        .where(and(eq(deviceBrokenInstalls.id, recordId), eq(deviceBrokenInstalls.status, 'open')))
        .returning({ id: deviceBrokenInstalls.id });
      if (linked.length === 0) {
        // The record closed between the read and the raise: the condition is already gone.
        await resolveAlert(alertId, 'Auto-resolved: the app is no longer missing', undefined, false, 'condition_cleared');
      }
      return 'raised';
    });
  } catch (error) {
    console.error(`[patchOutcomes] failed to raise the app-missing alert (record=${recordId}):`, error);
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      errorId: 'patch-app-missing-alert-failed',
      recordId,
    });
    await deferAfterFailure(recordId);
    return 'skipped';
  }
}

/** A raise that failed is retried by the sweep rather than lost. Best effort. */
async function deferAfterFailure(recordId: string): Promise<void> {
  try {
    await runWithSystemDbAccess(() => db
      .update(deviceBrokenInstalls)
      .set({ alertDeferredUntil: new Date(Date.now() + APP_MISSING_DEFER_MS) })
      .where(and(eq(deviceBrokenInstalls.id, recordId), eq(deviceBrokenInstalls.status, 'open'), isNull(deviceBrokenInstalls.alertId))));
  } catch (error) {
    captureException(error instanceof Error ? error : new Error(String(error)));
  }
}

/** Resolves the record's alert, if it has one. Called when a record closes. Never throws. */
export async function resolveAppMissingAlert(input: { recordId: string; note: string }): Promise<void> {
  try {
    await runWithSystemDbAccess(async () => {
      const [rec] = await db
        .select({ alertId: deviceBrokenInstalls.alertId })
        .from(deviceBrokenInstalls)
        .where(eq(deviceBrokenInstalls.id, input.recordId))
        .limit(1);
      if (!rec?.alertId) return;
      await resolveAlert(rec.alertId, input.note, undefined, false, 'condition_cleared');
    });
  } catch (error) {
    console.error(`[patchOutcomes] failed to resolve the app-missing alert (record=${input.recordId}):`, error);
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      errorId: 'patch-app-missing-alert-resolve-failed',
      recordId: input.recordId,
    });
  }
}

/**
 * Raises the alerts a suppressing window deferred, for records still open with no alert whose
 * deferral time has passed. Called by the broken-install sweep. Returns how many it raised.
 */
export async function raiseDeferredAppMissingAlerts(now: Date = new Date()): Promise<number> {
  const due = await runWithSystemDbAccess(() => db
    .select({ id: deviceBrokenInstalls.id })
    .from(deviceBrokenInstalls)
    .innerJoin(devices, eq(devices.id, deviceBrokenInstalls.deviceId))
    .where(and(
      eq(deviceBrokenInstalls.status, 'open'),
      isNull(deviceBrokenInstalls.alertId),
      lte(deviceBrokenInstalls.alertDeferredUntil, now),
      // A parked device is left out here, so it never fills the batch.
      notParkedDeviceCondition(),
    ))
    .orderBy(asc(deviceBrokenInstalls.alertDeferredUntil))
    .limit(DEFERRED_BATCH));
  let raised = 0;
  for (const { id } of due) {
    if ((await emitAppMissingAlert({ recordId: id })) === 'raised') raised++;
  }
  return raised;
}

/**
 * Resolves the still-open alerts of records that have closed: a resolve that failed when its record
 * closed (Redis or DB down) is retried here rather than leaving the alert open for good. Called by
 * the broken-install sweep. Returns how many it resolved. Never throws per alert.
 */
export async function resolveStaleAppMissingAlerts(): Promise<number> {
  const stale = await runWithSystemDbAccess(() => db
    .select({ recordId: deviceBrokenInstalls.id, alertId: alerts.id, status: deviceBrokenInstalls.status })
    .from(deviceBrokenInstalls)
    .innerJoin(alerts, eq(alerts.id, deviceBrokenInstalls.alertId))
    .where(and(
      ne(deviceBrokenInstalls.status, 'open'),
      isNotNull(deviceBrokenInstalls.alertId),
      inArray(alerts.status, OPEN_ALERT_STATUSES),
      // An open record of the same device and package that took this alert over keeps it open.
      sql`NOT EXISTS (SELECT 1 FROM device_broken_installs o
                       WHERE o.alert_id = ${deviceBrokenInstalls.alertId} AND o.status = 'open')`,
    ))
    .limit(DEFERRED_BATCH));
  let resolved = 0;
  for (const row of stale) {
    try {
      await runWithSystemDbAccess(() => resolveAlert(
        row.alertId,
        row.status === 'dismissed' ? 'Dismissed: the app is not needed on this device' : 'Auto-resolved: the app is no longer missing',
        undefined,
        false,
        'condition_cleared',
      ));
      resolved++;
    } catch (error) {
      console.error(`[patchOutcomes] failed to resolve a stale app-missing alert (record=${row.recordId}):`, error);
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        errorId: 'patch-app-missing-alert-resolve-failed',
        recordId: row.recordId,
      });
    }
  }
  return resolved;
}
