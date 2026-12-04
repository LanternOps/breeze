/**
 * The nightly `disk_runway` alert pass for one org (disk space over time,
 * #13090, contract C7). Runs from the alert worker's `evaluate-disk-runway`
 * job, which the stored-forecast hook enqueues once per org and day
 * (`forecastHook.ts`). Never on the heartbeat and never from the minute device
 * sweep, so a device's alert opens and closes whether or not it is online.
 *
 *   1. Gate (one statement): the org is active, not Quick Support, not a
 *      holding org, and it has an enabled `disk_runway` definition of its own
 *      or its partner's (`org_id IS NULL AND partner_id = org's partner`,
 *      never `org_id = $org` alone), or an open `disk_runway` alert. Otherwise
 *      the pass ends here.
 *   2. Retirement, in one transaction: every open `disk_runway` alert whose
 *      volume row is gone, whose forecast is cleared, or whose forecast is more
 *      than seven days old is resolved `source_retired`, whatever the monitor's
 *      auto-resolve says (the alert is about a forecast that no longer
 *      exists), and its recovery envelope is staged in the retirement outbox.
 *   3. Candidates (one statement): the org's managed devices with a volume
 *      that could breach (growing, recorded history only, projected within a
 *      year), on the stored-forecast partial index, plus the devices that hold
 *      an open `disk_runway` alert (so a recovery is seen).
 *   4. Per candidate: the ordinary monitor pipeline in `disk_runway` mode
 *      (`evaluateDiskRunwayAlertsForDevice`), each in its own top-level
 *      contexts, then the subject outbox drain after commit. One device's
 *      failure is counted and reported and costs only that device.
 *   5. The retired devices that were not candidates are drained too.
 *
 * Must run with no DB context held: the per-device catches rely on each
 * transaction being top-level, and the outbox drain refuses to run inside one.
 */
import { sql } from 'drizzle-orm';
import { db, hasDbAccessContext, withSystemDbAccessContext } from '../../../db';
import { evaluateDiskRunwayAlertsForDevice, resolveAlert, RESOLVABLE_ALERT_STATUSES } from '../../alertService';
import { stageRetiredSubjectResolution } from '../../hardwareHealth/retirementOutbox';
import { captureException } from '../../sentry';
import { drainSubjectAlertOutbox } from '../../subjectAlertOutbox';
import { isUnassignedPoolOrgType } from '../../unassignedPool/orgType';
import { notParkedDeviceCondition } from '../../unassignedPool/selectorPredicate';
import { daysBetween } from '../../volumeForecast';
import { DISK_RUNWAY_MAX_FORECAST_AGE_DAYS } from './rule';

const LOG_PREFIX = '[DiskRunwaySweep]';
const RETIRE_NOTE = 'Volume no longer has a storage forecast';
/** `withinDays` is at most 365, so a projection further out can never breach. */
const MAX_WITHIN_DAYS = 365;

export interface DiskRunwayOrgSweepResult {
  orgId: string;
  /** The UTC day the nightly scan ran for; every volume is counted from it. */
  today: string;
  /** True when the org passed the gate (it has a `disk_runway` monitor or an open `disk_runway` alert). */
  gated: boolean;
  candidates: number;
  devicesEvaluated: number;
  devicesFailed: number;
  retired: number;
  /** The retirement transaction failed and was reported; it runs again on the next pass. */
  retirementFailed: boolean;
  /** Outbox drains that failed; the fleet-wide minute drain publishes what they left. */
  drainsFailed: number;
  alertIds: string[];
}

function str(value: unknown, what: string): string {
  if (typeof value === 'string') return value;
  throw new TypeError(`disk runway sweep: ${what} is not a string`);
}

/** An open `disk_runway` alert, as alias `a`. Built per call, so importing this module reads nothing. */
function openRunwayAlert() {
  const statuses = sql.join(RESOLVABLE_ALERT_STATUSES.map((status) => sql`${status}`), sql`, `);
  return sql`a.status IN (${statuses}) AND a.context->>'source' = 'disk_runway'`;
}

interface Gate { eligible: boolean; hasMonitor: boolean; hasOpenAlert: boolean }

/** Statement 1. Caller holds a context. */
async function readGate(orgId: string): Promise<Gate | null> {
  const rows = await db.execute<{ status: unknown; type: unknown; has_monitor: unknown; has_open_alert: unknown }>(sql`
    SELECT o.status, o.type,
      EXISTS (
        SELECT 1 FROM monitor_definitions md
        WHERE md.kind = 'disk_runway' AND md.enabled = true
          AND (md.org_id = o.id OR (md.org_id IS NULL AND md.partner_id = o.partner_id))
      ) AS has_monitor,
      EXISTS (
        SELECT 1 FROM alerts a WHERE a.org_id = o.id AND ${openRunwayAlert()}
      ) AS has_open_alert
    FROM organizations o
    WHERE o.id = ${orgId}::uuid
  `);
  const row = rows[0];
  if (!row) return null;
  const type = row.type === null ? null : str(row.type, 'organizations.type');
  return {
    eligible: str(row.status, 'organizations.status') === 'active'
      && type !== 'quick_support'
      && !isUnassignedPoolOrgType(type),
    hasMonitor: row.has_monitor === true,
    hasOpenAlert: row.has_open_alert === true,
  };
}

/**
 * Resolve, `source_retired`, every open `disk_runway` alert of `orgId` whose
 * volume no longer has a usable stored forecast: the catalog row is gone, the
 * forecast is cleared, or it was computed more than seven days before `today`.
 * Stages each recovery envelope in the retirement outbox. The caller holds a
 * transaction and drains the returned devices after it commits.
 */
export async function retireDiskRunwayAlertsWithoutForecast(
  orgId: string,
  today: string,
): Promise<{ retired: number; deviceIds: string[] }> {
  const rows = await db.execute<{ id: unknown; device_id: unknown }>(sql`
    SELECT a.id, a.device_id
    FROM alerts a
    LEFT JOIN device_volumes v ON v.device_id = a.device_id AND v.volume_key = a.subject_key
    WHERE a.org_id = ${orgId}::uuid AND ${openRunwayAlert()}
      AND (
        v.id IS NULL
        OR v.forecast_state IS NULL
        OR v.forecast_computed_for IS NULL
        OR v.forecast_computed_for < ${today}::date - ${DISK_RUNWAY_MAX_FORECAST_AGE_DAYS}::integer
      )
    ORDER BY a.id
  `);
  let retired = 0;
  const deviceIds = new Set<string>();
  for (const row of rows) {
    const alertId = str(row.id, 'alerts.id');
    if (!await resolveAlert(alertId, RETIRE_NOTE, undefined, true, 'source_retired')) continue;
    await stageRetiredSubjectResolution(alertId);
    retired++;
    deviceIds.add(str(row.device_id, 'alerts.device_id'));
  }
  return { retired, deviceIds: [...deviceIds] };
}

/**
 * The org's managed devices worth a nightly pass: a volume that could breach
 * (growing, built on recorded days only, counted-from day within the last
 * seven, projected within a year), or an open `disk_runway` alert. The first
 * half reads the stored-forecast partial index `(org_id, projected_full_on)
 * WHERE forecast_state = 'growing'`. The caller holds a context.
 */
export async function selectDiskRunwayCandidateDeviceIds(orgId: string, today: string): Promise<string[]> {
  const rows = await db.execute<{ device_id: unknown }>(sql`
    SELECT devices.id AS device_id
    FROM devices
    WHERE devices.org_id = ${orgId}::uuid
      AND devices.is_ephemeral = false
      AND ${notParkedDeviceCondition()}
      AND devices.id IN (
        SELECT v.device_id FROM device_volumes v
        WHERE v.org_id = ${orgId}::uuid
          AND v.forecast_state = 'growing'
          AND v.forecast_uses_estimated = false
          AND v.forecast_computed_for >= ${today}::date - ${DISK_RUNWAY_MAX_FORECAST_AGE_DAYS}::integer
          AND v.projected_full_on <= GREATEST(v.forecast_computed_for, ${today}::date) + ${MAX_WITHIN_DAYS}::integer
        UNION
        SELECT a.device_id FROM alerts a
        WHERE a.org_id = ${orgId}::uuid AND ${openRunwayAlert()}
      )
    ORDER BY devices.id
  `);
  return rows.map((r) => str(r.device_id, 'devices.id'));
}

function report(issue: string, err: unknown, ids: Record<string, string>): void {
  console.error(`${LOG_PREFIX} ${issue}`, ids, err);
  captureException(err, undefined, { area: 'monitors', issue, ...ids });
}

/**
 * Run the nightly `disk_runway` pass for `orgId` on the day `today`
 * (`YYYY-MM-DD`, the day the forecast scan ran for). Rejects when the gate or
 * candidate read fails, so the job is retried; a retry opens nothing twice
 * (open alerts dedupe per rule, device and volume).
 */
export async function evaluateDiskRunwayAlertsForOrg(orgId: string, today: string): Promise<DiskRunwayOrgSweepResult> {
  if (hasDbAccessContext()) throw new Error('evaluateDiskRunwayAlertsForOrg must run with no DB context held');
  daysBetween(today, today); // a real calendar day, or RangeError

  const result: DiskRunwayOrgSweepResult = {
    orgId, today, gated: false, candidates: 0, devicesEvaluated: 0, devicesFailed: 0,
    retired: 0, retirementFailed: false, drainsFailed: 0, alertIds: [],
  };

  const gate = await withSystemDbAccessContext(() => readGate(orgId), 'disk-runway.gate');
  if (!gate || !gate.eligible || (!gate.hasMonitor && !gate.hasOpenAlert)) return result;
  result.gated = true;

  let retiredDeviceIds: string[] = [];
  try {
    const retired = await withSystemDbAccessContext(
      () => retireDiskRunwayAlertsWithoutForecast(orgId, today),
      'disk-runway.retire',
    );
    result.retired = retired.retired;
    retiredDeviceIds = retired.deviceIds;
  } catch (err) {
    // The whole transaction rolled back: nothing was retired. The handler
    // reports no subject for these volumes, so their alerts stay as they are
    // until the next pass retires them.
    result.retirementFailed = true;
    report('disk_runway_retire_failed', err, { orgId });
  }

  const candidates = await withSystemDbAccessContext(
    () => selectDiskRunwayCandidateDeviceIds(orgId, today),
    'disk-runway.candidates',
  );
  result.candidates = candidates.length;

  const drain = async (deviceId: string) => {
    try {
      await drainSubjectAlertOutbox(deviceId);
    } catch (err) {
      result.drainsFailed++;
      report('disk_runway_drain_failed', err, { orgId, deviceId });
    }
  };

  for (const deviceId of candidates) {
    try {
      result.alertIds.push(...await evaluateDiskRunwayAlertsForDevice(deviceId, today));
      result.devicesEvaluated++;
    } catch (err) {
      result.devicesFailed++;
      report('disk_runway_device_failed', err, { orgId, deviceId });
    }
    // Also after a failure: another of the device's rules may have committed a dispatch.
    await drain(deviceId);
  }

  const evaluated = new Set(candidates);
  for (const deviceId of retiredDeviceIds) {
    if (!evaluated.has(deviceId)) await drain(deviceId);
  }
  return result;
}
