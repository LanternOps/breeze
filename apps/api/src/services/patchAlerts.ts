/**
 * AI patch agent W04 (#5750) — server-side patch alert sources.
 *
 * Two producers, both writing through the shared alert machinery
 * (`createAlert` — cooldown, dedupe-on-open-alert, `alert.triggered`
 * publish), never a bare insert into `alerts` (that path skips every
 * consumer: notifications, escalation, automations, the AI verdict — #5241):
 *
 *   - `emitPatchJobFailureAlert` — one alert per (device, patch job) when a
 *     patch job's device terminalises as a genuine install failure
 *     (`patchJobFinalizer.ts`).
 *   - `emitRebootPendingAlert` — one alert per device whose reboot has been
 *     pending longer than `REBOOT_PENDING_ALERT_THRESHOLD_DAYS`, raised from
 *     the 10-minute maintenance-reboot sweep (`maintenanceRebootWorker.ts`).
 *     The same sweep clears it (`resolveClearedRebootPendingAlerts`) once the
 *     device stops reporting a pending reboot.
 *
 * Both templates are GLOBAL rows (org_id IS NULL AND partner_id IS NULL —
 * legal per `alert_templates_one_owner_chk`, see `db/schema/alerts.ts`), and
 * every rule that fires off them is org-owned, created lazily the same way
 * `policyAlertBridge.ts` creates its policy-violation rule — this module
 * copies that shape.
 */

import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { alertRules, alertTemplates, alerts, devices, patchJobResults, patchJobs } from '../db/schema';
import { createAlert, resolveAlert, RESOLVABLE_ALERT_STATUSES } from './alertService';
import { insertBuiltInAlertRule, type BuiltInAlertRuleSource } from './builtInAlertRules';
import { checkDeviceMaintenanceWindow } from './featureConfigResolver';
import { captureException } from './sentry';
import { sqlTimestamp } from './portal/sqlTimestamp';
import { PATCH_ALERT_CATEGORY } from '@breeze/shared';

export { PATCH_ALERT_CATEGORY };

const { db } = dbModule;

/**
 * Same guard-pattern as `policyAlertBridge.ts` / `maintenanceRebootWorker.ts`
 * (so a unit test can mock `../db` without providing every export), extended
 * with `runOutsideDbContext` because this module's writes (a global template
 * row with no org/partner axis, an org-owned rule, the alert itself) must
 * succeed regardless of the ambient request/job context the emitter is
 * called from.
 *
 * Maintenance suppression reads the config-policy window through
 * `checkDeviceMaintenanceWindow` (the same read `alertService` uses for
 * config-policy alerts and `processRebootCandidate` uses in the sweep) —
 * never `maintenanceService.isDeviceInMaintenance`, whose own
 * `runOutsideDbContext(withSystemDbAccessContext(…))` would hold a second
 * pooled connection under the caller's open system context (the sweep, the
 * finalizer).
 */
export async function runWithSystemDbAccess<T>(fn: () => Promise<T>): Promise<T> {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') return fn();
  // Already system-scoped (the reboot sweep, a worker) → run in place rather
  // than holding a second pooled connection for nothing.
  const current = dbModule.getCurrentDbAccessContext;
  if (typeof current === 'function' && current()?.scope === 'system') return fn();
  const outside = dbModule.runOutsideDbContext;
  return typeof outside === 'function' ? outside(() => withSystem(fn)) : withSystem(fn);
}

const PATCH_JOB_FAILURE_TEMPLATE_NAME = 'Patch job failure';
const REBOOT_PENDING_TEMPLATE_NAME = 'Reboot pending too long';
/**
 * `alerts.context.source` on a reboot-pending alert. The mobile inbox returns
 * it so the app can offer "Reboot now" on exactly these alerts; changing it
 * silently removes that button.
 */
export const REBOOT_PENDING_ALERT_SOURCE = 'maintenance-reboot-sweep';

const PATCH_JOB_FAILURE_RULE_NAME = 'Patch job failures';
const REBOOT_PENDING_RULE_NAME = 'Reboot pending too long';

export const REBOOT_PENDING_ALERT_THRESHOLD_DAYS = 7;

type AlertSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type PatchAlertTemplateConfig = {
  name: string;
  severity: AlertSeverity;
  cooldownMinutes: number;
  conditions: { source: BuiltInAlertRuleSource };
  titleTemplate: string;
  messageTemplate: string;
};

const PATCH_JOB_FAILURE_TEMPLATE: PatchAlertTemplateConfig = {
  name: PATCH_JOB_FAILURE_TEMPLATE_NAME,
  severity: 'high',
  cooldownMinutes: 240,
  conditions: { source: 'patch-job-finalizer' },
  titleTemplate: 'Patch job failed on {{hostname}}',
  messageTemplate: '{{failedCount}} patch(es) failed to install on {{hostname}}.',
};

const REBOOT_PENDING_TEMPLATE: PatchAlertTemplateConfig = {
  name: REBOOT_PENDING_TEMPLATE_NAME,
  severity: 'medium',
  cooldownMinutes: 1440,
  conditions: { source: REBOOT_PENDING_ALERT_SOURCE },
  titleTemplate: 'Reboot pending on {{hostname}}',
  messageTemplate: '{{hostname}} has needed a restart for {{days}} day(s).',
};

// ---------------------------------------------------------------------------
// Template + rule provisioning (idempotent-by-name, like policyAlertBridge)
// ---------------------------------------------------------------------------

/**
 * Finds or creates the GLOBAL (org_id IS NULL AND partner_id IS NULL)
 * template for a patch alert source. There is no unique index on name, so a
 * race can legally produce two rows; resolution always takes the first by
 * `createdAt asc`, matching `policyAlertBridge.ensureTemplate`'s ordering
 * rationale.
 */
export async function ensureGlobalTemplate(config: PatchAlertTemplateConfig): Promise<string> {
  const [existing] = await db
    .select({ id: alertTemplates.id })
    .from(alertTemplates)
    .where(
      and(
        isNull(alertTemplates.orgId),
        isNull(alertTemplates.partnerId),
        eq(alertTemplates.name, config.name),
      ),
    )
    .orderBy(asc(alertTemplates.createdAt))
    .limit(1);

  if (existing) {
    return existing.id;
  }

  const [created] = await db
    .insert(alertTemplates)
    .values({
      orgId: null,
      partnerId: null,
      name: config.name,
      description: `Auto-generated template for ${config.name}`,
      category: PATCH_ALERT_CATEGORY,
      conditions: config.conditions,
      severity: config.severity,
      titleTemplate: config.titleTemplate,
      messageTemplate: config.messageTemplate,
      autoResolve: false,
      isBuiltIn: true,
      cooldownMinutes: config.cooldownMinutes,
    })
    .returning({ id: alertTemplates.id });

  if (!created) {
    throw new Error(`[patchAlerts] failed to create template "${config.name}"`);
  }

  return created.id;
}

export async function ensurePatchAlertRule(
  orgId: string,
  ruleName: string,
  config: PatchAlertTemplateConfig,
): Promise<string> {
  const [existing] = await db
    .select({ id: alertRules.id })
    .from(alertRules)
    .where(and(eq(alertRules.orgId, orgId), eq(alertRules.name, ruleName), isNull(alertRules.retiredAt)))
    .limit(1);

  if (existing) {
    return existing.id;
  }

  const templateId = await ensureGlobalTemplate(config);

  // Concurrent first fire in an org: the unique index makes the loser of the
  // race return the winner's row instead of inserting a second one (#7650).
  return insertBuiltInAlertRule({
    orgId,
    templateId,
    name: ruleName,
    overrideSettings: { source: config.conditions.source },
  });
}

/** Exported for testing / reuse; the emitters call this themselves. */
export async function ensurePatchJobFailureRule(orgId: string): Promise<string> {
  return ensurePatchAlertRule(orgId, PATCH_JOB_FAILURE_RULE_NAME, PATCH_JOB_FAILURE_TEMPLATE);
}

/** Exported for testing / reuse; the emitters call this themselves. */
export async function ensureRebootPendingRule(orgId: string): Promise<string> {
  return ensurePatchAlertRule(orgId, REBOOT_PENDING_RULE_NAME, REBOOT_PENDING_TEMPLATE);
}

// ---------------------------------------------------------------------------
// Patch job failure
// ---------------------------------------------------------------------------

export type EmitPatchJobFailureAlertInput = {
  orgId: string;
  deviceId: string;
  patchJobId: string;
  /** Omit to have the emitter read `devices.hostname` itself. */
  hostname?: string | null;
  failedCount: number;
  errorMessage: string | null;
};

async function loadHostname(deviceId: string, orgId: string): Promise<string | null> {
  const [row] = await db
    .select({ hostname: devices.hostname })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
    .limit(1);
  return row?.hostname ?? null;
}

/**
 * One alert per (device, patch job) when the device's install terminalised
 * as a genuine failure. Called by `patchJobFinalizer.ts` after its write
 * commits — see the `isGenuineFailure` classification there for which
 * terminals qualify (never `expired`/`cancelled`/`superseded`, never a
 * reboot-required successful install).
 *
 * Never throws: alerting must not break job finalisation.
 */
export async function emitPatchJobFailureAlert(
  input: EmitPatchJobFailureAlertInput,
): Promise<string | null> {
  const { orgId, deviceId, patchJobId, failedCount, errorMessage } = input;
  try {
    const maintenance = await checkDeviceMaintenanceWindow(deviceId);
    if (maintenance.active && maintenance.suppressAlerts) {
      console.log(
        `[patchAlerts] skipping patch job failure alert for device ${deviceId}: `
        + 'active maintenance window suppresses alerts',
      );
      return null;
    }

    return await runWithSystemDbAccess(async () => {
      const hostname = input.hostname !== undefined ? input.hostname : await loadHostname(deviceId, orgId);
      const label = hostname ?? deviceId;

      const ruleId = await ensurePatchJobFailureRule(orgId);

      const fullMessage =
        `${failedCount} patch(es) failed to install on ${label}.`
        + (errorMessage ? ` ${errorMessage}` : '');
      // Bound alert fan-out to notifications and the event bus. Full installer
      // output remains in patch_job_results, including for truncated alerts.
      const messageCodePoints = Array.from(fullMessage);
      const message = messageCodePoints.length > 4000
        ? messageCodePoints.slice(0, 3999).join('') + '…'
        : fullMessage;

      return createAlert({
        ruleId,
        deviceId,
        orgId,
        severity: 'high',
        title: `Patch job failed on ${label}`,
        message,
        context: {
          source: 'patch-job-finalizer',
          patchJobId,
          failedCount,
          category: PATCH_ALERT_CATEGORY,
        },
      });
    });
  } catch (error) {
    console.error(
      `[patchAlerts] failed to emit patch job failure alert (device=${deviceId} job=${patchJobId}):`,
      error,
    );
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      errorId: 'patch-job-failure-alert-failed',
      orgId,
      deviceId,
      patchJobId,
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Reboot pending too long
// ---------------------------------------------------------------------------

/**
 * PURE. Computes the lower bound of "since when has this device needed a
 * reboot": last boot (`now - uptimeSeconds`), or the oldest patch result that
 * flagged `reboot_required` when that is AFTER last boot (a reboot flag from
 * before the last boot is stale — the device already restarted since).
 *
 * Returns null when uptime is unknown — we never alert on an unknown boot
 * time.
 */
export function rebootPendingSince(input: {
  uptimeSeconds: number | null;
  oldestRebootRequiredSince: Date | null;
  now: Date;
}): Date | null {
  const { uptimeSeconds, oldestRebootRequiredSince, now } = input;
  if (uptimeSeconds === null || uptimeSeconds === undefined) return null;

  const lastBoot = new Date(now.getTime() - uptimeSeconds * 1000);

  if (oldestRebootRequiredSince && oldestRebootRequiredSince.getTime() > lastBoot.getTime()) {
    return oldestRebootRequiredSince;
  }

  return lastBoot;
}

/** Whole days between `since` and `now`, floored. */
export function rebootPendingDays(since: Date, now: Date): number {
  const ms = now.getTime() - since.getTime();
  return Math.floor(ms / (24 * 60 * 60 * 1000));
}

/**
 * The oldest `patch_job_results` row for this device (within this org's
 * jobs) that completed with `reboot_required = true`. A lower bound only:
 * `rebooted_at` is not consulted here (the caller reads live device state,
 * `devices.pending_reboot`, to decide whether to call this at all).
 */
export async function loadOldestRebootRequiredSince(
  deviceId: string,
  orgId: string,
): Promise<Date | null> {
  const [row] = await db
    .select({ oldest: sql<Date | string | null>`MIN(${patchJobResults.completedAt})` })
    .from(patchJobResults)
    .innerJoin(patchJobs, and(eq(patchJobs.id, patchJobResults.jobId), eq(patchJobs.orgId, orgId)))
    .where(
      and(
        eq(patchJobResults.deviceId, deviceId),
        eq(patchJobResults.status, 'completed'),
        eq(patchJobResults.rebootRequired, true),
      ),
    );

  // `sql<Date | null>` is a type annotation only: postgres-js hands a raw
  // aggregate back as text (#6835), and `completed_at` is `timestamp` WITHOUT
  // time zone, so the text carries no offset. `sqlTimestamp` reads it as UTC
  // and throws on junk (the sweep catches and reports per device).
  return sqlTimestamp(row?.oldest);
}

export type EmitRebootPendingAlertInput = {
  orgId: string;
  deviceId: string;
  hostname: string | null;
  uptimeSeconds: number | null;
  oldestRebootRequiredSince: Date | null;
  now?: Date;
};

/**
 * One alert per device whose reboot has been pending at least
 * `REBOOT_PENDING_ALERT_THRESHOLD_DAYS`. Called from the maintenance-reboot
 * sweep for a candidate the sweep did NOT just reboot.
 *
 * Never throws: alerting must not break the sweep.
 */
export async function emitRebootPendingAlert(
  input: EmitRebootPendingAlertInput,
): Promise<string | null> {
  const { orgId, deviceId, hostname, uptimeSeconds, oldestRebootRequiredSince } = input;
  const now = input.now ?? new Date();

  try {
    const since = rebootPendingSince({ uptimeSeconds, oldestRebootRequiredSince, now });
    if (!since) return null;

    const days = rebootPendingDays(since, now);
    if (days < REBOOT_PENDING_ALERT_THRESHOLD_DAYS) return null;

    const maintenance = await checkDeviceMaintenanceWindow(deviceId);
    if (maintenance.active && maintenance.suppressAlerts) {
      console.log(
        `[patchAlerts] skipping reboot pending alert for device ${deviceId}: `
        + 'active maintenance window suppresses alerts',
      );
      return null;
    }

    const label = hostname ?? deviceId;

    return await runWithSystemDbAccess(async () => {
      const ruleId = await ensureRebootPendingRule(orgId);

      return createAlert({
        ruleId,
        deviceId,
        orgId,
        severity: 'medium',
        title: `Reboot pending on ${label}`,
        message: `${label} has needed a restart for ${days} day(s).`,
        context: {
          source: REBOOT_PENDING_ALERT_SOURCE,
          pendingSince: since.toISOString(),
          pendingDays: days,
          category: PATCH_ALERT_CATEGORY,
        },
      });
    });
  } catch (error) {
    console.error(`[patchAlerts] failed to emit reboot pending alert (device=${deviceId}):`, error);
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      errorId: 'reboot-pending-alert-failed',
      orgId,
      deviceId,
    });
    return null;
  }
}

/**
 * The candidates for which {@link emitRebootPendingAlert} would write nothing,
 * whatever their maintenance window says, answered for many devices at once:
 *
 *   - the reboot has not been pending for the threshold yet, or
 *   - every live built-in rule of the device's organization is inactive or
 *     already holds an open alert for the device (what `createAlert` dedupes on).
 *
 * Only ever rules a device out. One that is absent from the answer (no rule
 * yet, a cooldown, a flapping device) is for the emitter to decide.
 */
export async function loadDevicesWithNoRebootAlertDue(
  candidates: ReadonlyArray<{ id: string; orgId: string; uptimeSeconds: number | null }>,
  now = new Date(),
): Promise<Set<string>> {
  const due = (uptimeSeconds: number | null, oldestRebootRequiredSince: Date | null) => {
    const since = rebootPendingSince({ uptimeSeconds, oldestRebootRequiredSince, now });
    return since !== null && rebootPendingDays(since, now) >= REBOOT_PENDING_ALERT_THRESHOLD_DAYS;
  };
  // The last boot is the earliest a reboot can have been pending since, so a
  // device that booted recently needs no read at all.
  let open = candidates.filter((device) => due(device.uptimeSeconds, null));
  if (open.length > 0) {
    const rules = await db
      .select({ id: alertRules.id, orgId: alertRules.orgId, isActive: alertRules.isActive })
      .from(alertRules)
      .where(and(
        inArray(alertRules.orgId, [...new Set(open.map((device) => device.orgId))]),
        eq(alertRules.name, REBOOT_PENDING_RULE_NAME),
        isNull(alertRules.retiredAt),
      ));
    const held = rules.length === 0 ? [] : await db
      .select({ ruleId: alerts.ruleId, deviceId: alerts.deviceId })
      .from(alerts)
      .where(and(
        inArray(alerts.ruleId, rules.map((rule) => rule.id)),
        inArray(alerts.deviceId, open.map((device) => device.id)),
        isNull(alerts.subjectKey),
        inArray(alerts.status, ['active', 'acknowledged', 'suppressed']),
      ));
    const heldKeys = new Set(held.map((alert) => `${alert.ruleId}:${alert.deviceId}`));
    open = open.filter((device) => {
      const own = rules.filter((rule) => rule.orgId === device.orgId);
      return own.length === 0 || own.some((rule) => rule.isActive !== false && !heldKeys.has(`${rule.id}:${device.id}`));
    });
  }
  if (open.length > 0) {
    // `loadOldestRebootRequiredSince` for all of them.
    const history = await db
      .select({
        deviceId: patchJobResults.deviceId,
        orgId: patchJobs.orgId,
        oldest: sql<Date | string | null>`MIN(${patchJobResults.completedAt})`,
      })
      .from(patchJobResults)
      .innerJoin(patchJobs, eq(patchJobs.id, patchJobResults.jobId))
      .where(and(
        inArray(patchJobResults.deviceId, open.map((device) => device.id)),
        eq(patchJobResults.status, 'completed'),
        eq(patchJobResults.rebootRequired, true),
      ))
      .groupBy(patchJobResults.deviceId, patchJobs.orgId);
    const oldest = new Map(history.map((row) => [`${row.orgId}:${row.deviceId}`, sqlTimestamp(row.oldest)]));
    open = open.filter((device) => due(device.uptimeSeconds, oldest.get(`${device.orgId}:${device.id}`) ?? null));
  }
  const undecided = new Set(open.map((device) => device.id));
  return new Set(candidates.map((device) => device.id).filter((id) => !undecided.has(id)));
}

/** Per-tick cap; the rest are picked up on the next sweep. */
const REBOOT_PENDING_RESOLVE_BATCH = 500;

/**
 * Resolves every open reboot-pending alert whose device no longer reports a
 * pending reboot. The emitter's sweep only visits `pending_reboot = true`
 * devices, so without this a device that restarted dropped out of the sweep
 * and its alert stayed open for good (the template is `autoResolve: false`, so
 * nothing else clears it).
 *
 * Same status rule as the warranty and script-exit-code resolvers: `active`,
 * `acknowledged` and TIMED suppressions resolve; `dismissed` is terminal and an
 * indefinite ("Forever") suppression survives. The status filter
 * matches the predicate of the partial `alerts_open_rule_device_subject_uidx`
 * index, so the planner can scan open alerts rather than the whole table.
 *
 * Returns how many alerts this call resolved (a concurrent manual resolve
 * loses nothing: `resolveAlert`'s status CAS picks one winner).
 */
export async function resolveClearedRebootPendingAlerts(): Promise<number> {
  const rows = await db
    .select({ id: alerts.id })
    .from(alerts)
    .innerJoin(alertRules, eq(alertRules.id, alerts.ruleId))
    .innerJoin(devices, eq(devices.id, alerts.deviceId))
    .where(
      and(
        eq(alertRules.name, REBOOT_PENDING_RULE_NAME),
        sql`${alerts.context}->>'source' = ${REBOOT_PENDING_ALERT_SOURCE}`,
        inArray(alerts.status, [...RESOLVABLE_ALERT_STATUSES]),
        or(ne(alerts.status, 'suppressed'), isNotNull(alerts.suppressedUntil)),
        eq(devices.pendingReboot, false),
      ),
    )
    .orderBy(alerts.createdAt)
    .limit(REBOOT_PENDING_RESOLVE_BATCH);

  let resolved = 0;
  for (const row of rows) {
    // Isolate each row: one bad alert must not strand the rest of the batch.
    try {
      if (await resolveAlert(row.id, 'Auto-resolved: the device no longer needs a restart', undefined, false, 'condition_cleared')) {
        resolved++;
      }
    } catch (error) {
      console.error(`[patchAlerts] failed to resolve cleared reboot pending alert (alert=${row.id}):`, error);
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        errorId: 'reboot-pending-alert-resolve-failed',
        alertId: row.id,
      });
    }
  }
  return resolved;
}
