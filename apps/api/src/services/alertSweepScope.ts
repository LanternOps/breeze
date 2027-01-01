/**
 * #13616 — which devices the alert sweep must evaluate.
 *
 * The per-minute sweep (`processEvaluateAll` in `jobs/alertWorker.ts`) used to
 * enqueue one `evaluate-device` job per online device. For a device with no
 * applicable rule and no open monitor episode that job only reads: its prelude
 * finds nothing and it returns. `selectDevicesWithAlertWork` answers the same
 * question for a whole chunk of devices in one statement, so the sweep
 * enqueues only the devices whose job could do something.
 *
 * The test is a SUPERSET of what the per-device path acts on, never a subset.
 * A device is returned when either holds:
 *
 *   1. It has an open monitor episode (`openMonitorEpisodeCondition`, the same
 *      predicate the prelude's detach read uses). With no rule left, that job
 *      detaches the monitor and resolves its alerts (#13081). Without an open
 *      episode, the per-device path touches no alert when no rule applies.
 *   2. A live rule (`liveAlertRuleConditions`) is owned by the device's org or
 *      is partner-wide for that org's partner (`alertRuleOwnedBy`, the
 *      ownership `getApplicableRules` filters by), AND the rule either targets
 *      something other than a monitor, or targets a monitor that at least one
 *      configuration policy attaches (`config_policy_monitors`).
 *
 * Why that is a superset of `getApplicableRules(device)`: every rule it can
 * return passes the same ownership and live filters. Its target conditions
 * only narrow further, and are ignored here (coarse). A `monitor` rule
 * applies only when `resolveMonitorsForDevice` returns its monitor enabled,
 * and the resolver builds every result from a `config_policy_monitors` row,
 * so a monitor no policy attaches can never apply. Assignment targeting,
 * role/OS filters, replace links and per-attachment `enabled` only narrow the
 * resolver's answer, and are ignored here too.
 *
 * What it deliberately does not reproduce: the target matching of
 * `getApplicableRules` and the policy resolution of `resolveMonitorsForDevice`.
 * Both stay the single authority, evaluated per device by the job. Copying
 * either into this statement would be a second definition that could drift
 * and silently skip a device; the parts shared here are exported once and
 * used by both paths, or pinned by a contract test.
 *
 * Granularity, therefore: a device is skipped only when its org and partner
 * own no live non-monitor rule and no live monitor rule that any policy
 * attaches, and it has no open episode. Unattached monitors (every partner's
 * built-in defaults until an MSP attaches them) do not count.
 */
import { and, asc, eq, exists, gt, gte, inArray, isNotNull, isNull, ne, not, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { db } from '../db';
import { alertRules, configPolicyMonitors, devices, monitorDefinitions, monitorDeviceState, organizations } from '../db/schema';
import { alertEligibleDeviceCondition, alertEligibleOrgCondition } from './alertSweepEligibility';
import { OFFLINE_BACKUP_DEVICE_ROLE } from './monitors/monitorEvaluationPass';

/**
 * #2128 — a rule governs a device when its own org owns it, or it is
 * partner-wide (org_id NULL) for that org's partner. Values or columns: the
 * evaluator passes the device's ids, the sweep's chunk read correlates on the
 * device row. A NULL partner never matches the second branch.
 */
export function alertRuleOwnedBy(orgId: string | SQLWrapper, partnerId: string | SQLWrapper): SQL {
  return sql`(${alertRules.orgId} = ${orgId} OR (${alertRules.orgId} IS NULL AND ${alertRules.partnerId} = ${partnerId}))`;
}

/**
 * A rule the evaluator can return at all: active and not retired. The same two
 * conditions `getApplicableRules` writes inline (both pinned by
 * retiredSourceReaders.contract.test.ts). This read may have fewer
 * conditions than the evaluator, never more.
 */
export function liveAlertRuleConditions(): SQL[] {
  return [eq(alertRules.isActive, true) as SQL, isNull(alertRules.retiredAt) as SQL];
}

/** The device has an open episode on some monitor (`monitor_device_state_device_idx`). */
export function openMonitorEpisodeCondition(deviceId: string | SQLWrapper): SQL {
  return and(
    eq(monitorDeviceState.deviceId, deviceId),
    isNotNull(monitorDeviceState.currentEpisodeId),
  ) as SQL;
}

/**
 * The ids, among `deviceIds`, whose per-device alert evaluation could act (see
 * the module comment). One statement; runs in the caller's context, which must
 * see every org (the sweep's system context).
 */
export async function selectDevicesWithAlertWork(deviceIds: readonly string[]): Promise<Set<string>> {
  if (deviceIds.length === 0) return new Set();

  const hasOpenEpisode = exists(
    db.select({ one: sql`1` }).from(monitorDeviceState).where(openMonitorEpisodeCondition(devices.id)),
  );
  const monitorIsAttached = exists(
    db.select({ one: sql`1` }).from(configPolicyMonitors).where(eq(configPolicyMonitors.monitorId, alertRules.targetId)),
  );
  const hasCandidateRule = exists(
    db.select({ one: sql`1` }).from(alertRules).where(and(
      alertRuleOwnedBy(devices.orgId, organizations.partnerId),
      ...liveAlertRuleConditions(),
      or(ne(alertRules.targetType, 'monitor'), monitorIsAttached),
    )),
  );

  const rows = await db
    .select({ id: devices.id })
    .from(devices)
    // LEFT: an org row that does not resolve leaves only the org's own rules,
    // as `alertRuleOwnershipConditionForOrg` does.
    .leftJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(inArray(devices.id, [...deviceIds]), or(hasOpenEpisode, hasCandidateRule)));

  return new Set(rows.map((r) => r.id));
}

/** What the per-minute sweep takes: an online device that was seen since `recentThreshold`. */
export function sweptOnlineDeviceCondition(recentThreshold: Date): SQL {
  return and(eq(devices.status, 'online'), gte(devices.lastSeenAt, recentThreshold)) as SQL;
}

/**
 * #13899 — one page (by id) of the servers the per-minute sweep leaves out and
 * that a backup monitor may watch: a live `backup_continuity` monitor of the
 * device's org or partner that some policy attaches. Also those with an open
 * episode of such a monitor, which may have to be detached. Coarse like
 * {@link selectDevicesWithAlertWork}; the evaluation decides whether the
 * monitor applies and whether backups are configured. Out of service devices
 * (decommissioned, quarantined, not yet approved) are not watched.
 */
export async function selectOfflineDevicesWithBackupMonitor(
  recentThreshold: Date,
  page: { after: string | null; limit: number },
): Promise<Array<{ id: string; orgId: string }>> {
  const hasBackupMonitor = exists(
    db.select({ one: sql`1` }).from(alertRules)
      .innerJoin(monitorDefinitions, eq(monitorDefinitions.id, alertRules.targetId))
      .where(and(
        alertRuleOwnedBy(devices.orgId, organizations.partnerId),
        ...liveAlertRuleConditions(),
        eq(alertRules.targetType, 'monitor'),
        eq(monitorDefinitions.kind, 'backup_continuity'),
        exists(
          db.select({ one: sql`1` }).from(configPolicyMonitors).where(eq(configPolicyMonitors.monitorId, alertRules.targetId)),
        ),
      )),
  );
  const hasOpenBackupEpisode = exists(
    db.select({ one: sql`1` }).from(monitorDeviceState)
      .innerJoin(monitorDefinitions, eq(monitorDefinitions.id, monitorDeviceState.monitorId))
      .where(and(
        eq(monitorDeviceState.deviceId, devices.id),
        isNotNull(monitorDeviceState.currentEpisodeId),
        eq(monitorDefinitions.kind, 'backup_continuity'),
      )),
  );
  return db
    .select({ id: devices.id, orgId: devices.orgId })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(
      alertEligibleOrgCondition(),
      alertEligibleDeviceCondition(),
      eq(devices.deviceRole, OFFLINE_BACKUP_DEVICE_ROLE),
      inArray(devices.status, ['online', 'offline', 'maintenance', 'updating']),
      // Never seen (NULL) is not online either.
      not(sql`COALESCE(${sweptOnlineDeviceCondition(recentThreshold)}, false)`),
      or(hasBackupMonitor, hasOpenBackupEpisode),
      page.after ? gt(devices.id, page.after) : undefined,
    ))
    .orderBy(asc(devices.id))
    .limit(page.limit);
}
