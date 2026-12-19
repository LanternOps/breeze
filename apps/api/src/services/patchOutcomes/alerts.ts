import { and, asc, eq, isNull, lte } from 'drizzle-orm';
import { PATCH_ALERT_CATEGORY } from '@breeze/shared';
import { db } from '../../db';
import { deviceBrokenInstalls, devices } from '../../db/schema';
import { createAlert, resolveAlert } from '../alertService';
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

/** The most deferred alerts one sweep raises. */
const DEFERRED_BATCH = 500;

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
        })
        .from(deviceBrokenInstalls)
        .leftJoin(devices, eq(devices.id, deviceBrokenInstalls.deviceId))
        .where(eq(deviceBrokenInstalls.id, recordId))
        .limit(1);
      if (!rec || rec.status !== 'open' || rec.alertId) return 'skipped';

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
      // Deactivated rule, or an open alert for this package already: nothing new to link.
      if (!alertId) return 'skipped';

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
    .where(and(
      eq(deviceBrokenInstalls.status, 'open'),
      isNull(deviceBrokenInstalls.alertId),
      lte(deviceBrokenInstalls.alertDeferredUntil, now),
    ))
    .orderBy(asc(deviceBrokenInstalls.alertDeferredUntil))
    .limit(DEFERRED_BATCH));
  let raised = 0;
  for (const { id } of due) {
    if ((await emitAppMissingAlert({ recordId: id })) === 'raised') raised++;
  }
  return raised;
}
