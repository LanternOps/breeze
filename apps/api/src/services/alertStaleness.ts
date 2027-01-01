/**
 * #13532 — which open alerts are stale: raised by a rule only the per-device
 * sweep evaluates, on a device that is offline, so nothing has collected new
 * evidence for them since the device went away.
 *
 * Derived, never stored. The one definition is the SQL condition below. The
 * alerts list (row flag and `stale` filter), the detail, the summary count
 * and the bulk resolve's `onlyIfStale` all use it, so they cannot disagree.
 *
 * It sits beside the sweep's own selection (`alertSweepScope.ts`,
 * `alertSweepEligibility.ts`) and shares the evaluator's table of monitor
 * kinds (`monitors/monitorEvaluationPass.ts`).
 *
 * An alert is matched through its rule, and only a rule compiled from a
 * monitor counts. That leaves out, on purpose, every alert the sweep never
 * re-evaluates even for an online device: alerts with no rule (warranty,
 * provider alerts, recurrence escalations, which a person closes) and those of
 * the built-in anchor rules (patch, policy compliance). Anything unknown is
 * therefore not stale, the safe side for a bulk resolve.
 */
import { and, eq, exists, inArray, not, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db';
import { alertRules, alerts, devices, monitorDefinitions } from '../db/schema';
import { OFFLINE_BACKUP_CHECK, OFFLINE_BACKUP_DEVICE_ROLE, STALE_WHILE_OFFLINE_MONITOR_KINDS } from './monitors/monitorEvaluationPass';

/** Only an open alert can be stale; a suppressed one is already out of the way. */
export const STALE_ALERT_STATUSES = ['active', 'acknowledged'] as const;

/**
 * True for a stale alert, false for every other row (never NULL, so
 * `not(...)` is its exact complement). Correlates on `alerts` alone and needs
 * no join, so the same condition works in a list, a count, a select column and
 * an UPDATE. Runs under the caller's RLS: a rule or device the caller cannot
 * read makes the alert not stale.
 */
export function staleAlertCondition(): SQL {
  // Aliased: the callers join `devices` and `alert_rules` themselves.
  const staleDevice = alias(devices, 'stale_device');
  const staleRule = alias(alertRules, 'stale_rule');
  const staleMonitor = alias(monitorDefinitions, 'stale_monitor');

  return and(
    inArray(alerts.status, [...STALE_ALERT_STATUSES]),
    eq(alerts.ownerKind, 'device'),
    exists(
      db.select({ one: sql`1` }).from(staleDevice).where(and(
        eq(staleDevice.id, alerts.deviceId),
        eq(staleDevice.orgId, alerts.orgId),
        eq(staleDevice.status, 'offline'),
      )),
    ),
    exists(
      db.select({ one: sql`1` }).from(staleRule)
        .innerJoin(staleMonitor, eq(staleMonitor.id, staleRule.managedByMonitorId))
        .where(and(
          eq(staleRule.id, alerts.ruleId),
          or(
            inArray(staleMonitor.kind, STALE_WHILE_OFFLINE_MONITOR_KINDS),
            // What the offline sweep of the backup monitors (#13899) leaves out.
            and(
              eq(staleMonitor.kind, 'backup_continuity'),
              or(
                sql`${staleMonitor.condition}->>'check' IS DISTINCT FROM ${OFFLINE_BACKUP_CHECK}`,
                not(exists(db.select({ one: sql`1` }).from(staleDevice)
                  .where(and(eq(staleDevice.id, alerts.deviceId), eq(staleDevice.deviceRole, OFFLINE_BACKUP_DEVICE_ROLE))))),
              ),
            ),
          ),
          // "All/any of" with an "offline" child is about the device being away.
          sql`NOT (${staleMonitor.condition} @> '{"children":[{"kind":"offline"}]}'::jsonb)`,
        )),
    ),
  )!;
}

/** `GET /alerts?stale=`: the stale alerts, or every other one. */
export function staleAlertFilter(stale: boolean): SQL {
  return stale ? staleAlertCondition() : not(staleAlertCondition());
}

/** {@link staleAlertCondition} as a boolean column of a query on `alerts`. */
export function staleAlertColumn(): SQL<boolean> {
  return sql<boolean>`(${staleAlertCondition()})`;
}

/** Whether one alert is stale now. The caller has already checked access to it. */
export async function isAlertStale(alertId: string): Promise<boolean> {
  const [row] = await db
    .select({ stale: staleAlertColumn() })
    .from(alerts)
    .where(eq(alerts.id, alertId))
    .limit(1);
  return row?.stale === true;
}

/**
 * The two fields a client reads. `deviceOfflineSince` is the device's last
 * contact (`last_seen_at`), set only on a stale alert. It is close to the last
 * evaluation but not the same instant, so say "device offline since", never
 * "last evaluated at". Null when the device was never seen.
 */
export function staleAlertFields(
  stale: boolean | null | undefined,
  deviceLastSeenAt: Date | null | undefined,
): { stale: boolean; deviceOfflineSince: Date | null } {
  return stale === true
    ? { stale: true, deviceOfflineSince: deviceLastSeenAt ?? null }
    : { stale: false, deviceOfflineSince: null };
}
