/**
 * Every write to `device_patch_compliance` (#15191), except the two that belong to a
 * device that changes hands: the reset of a new install (deviceInstallBoundary) and
 * the mark of a new organization (a trigger on the table).
 *
 * LOCK ORDER. One approval can mark thousands of rows while scans write the same
 * ones. So a transaction takes its other locks first and the rows of this table last,
 * and a writer of several rows locks them in the order of `device_id`
 * (`lockComplianceRows`). The worker's claim skips locked rows, so it never waits.
 * The changes that mark many devices do it after their commit (affectedDevices.ts).
 */
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { db, type Database } from '../../db';
import { devicePatchCompliance } from '../../db/schema';
import { notParkedDeviceCondition } from '../unassignedPool/selectorPredicate';
import type { DevicePatchComplianceResult } from './evaluate';
import type { ScannedPatchGroups } from './scannedGroups';

type Executor = Pick<Database, 'select' | 'update' | 'execute'>;

/** A change waits this long, so that a burst of them is judged once. */
export const PATCH_COMPLIANCE_DEBOUNCE_MS = 20_000;
/** How long a claimed device is left alone: also the pause after a failure or a crash. */
export const PATCH_COMPLIANCE_CLAIM_MS = 15 * 60_000;

/**
 * The first change sets the time, so changes that keep coming cannot put the
 * evaluation off. On a claimed row it takes the place of the claim's future time.
 */
const mark = () => ({
  dirtyAt: sql`LEAST(${devicePatchCompliance.dirtyAt}, now())`,
  dirtySeq: sql`${devicePatchCompliance.dirtySeq} + 1`,
});

const seconds = (ms: number) => sql`make_interval(secs => ${ms / 1000})`;

async function lockComplianceRows(executor: Executor, deviceIds: readonly string[]): Promise<void> {
  await executor
    .select({ deviceId: devicePatchCompliance.deviceId })
    .from(devicePatchCompliance)
    .where(inArray(devicePatchCompliance.deviceId, [...deviceIds]))
    .orderBy(asc(devicePatchCompliance.deviceId))
    .for('no key update');
}

/**
 * A device sent a patch report: keep the date of each group it scanned and judge the
 * device again. Call it last in the transaction that stores the report. A device
 * without a row yet gets one from the worker, with its dates.
 */
export async function recordPatchReport(executor: Executor, deviceId: string, scanned: ScannedPatchGroups): Promise<void> {
  await executor
    .update(devicePatchCompliance)
    .set({
      ...(scanned.os ? { osScannedAt: sql`now()` } : {}),
      ...(scanned.thirdParty ? { thirdPartyScannedAt: sql`now()` } : {}),
      ...mark(),
    })
    .where(eq(devicePatchCompliance.deviceId, deviceId));
}

/** Marks up to a batch of devices to be judged again. One without a row is judged when it gets one. */
export async function markDevicesForEvaluation(deviceIds: readonly string[]): Promise<void> {
  if (deviceIds.length === 0) return;
  await lockComplianceRows(db, deviceIds);
  await db.update(devicePatchCompliance).set(mark()).where(inArray(devicePatchCompliance.deviceId, [...deviceIds]));
}

/**
 * Creates the missing rows, at most `limit`, ready to be judged at once. The scan
 * dates are the later of the device's last full scan and the newest check of a patch
 * of the group. Quick Support devices and devices not assigned to an organization yet
 * are not managed, so they get no row.
 */
export async function createMissingComplianceRows(limit: number): Promise<number> {
  const created = await db.execute(sql`
    INSERT INTO device_patch_compliance (device_id, org_id, os_scanned_at, third_party_scanned_at, dirty_at, dirty_seq)
    SELECT d.id, d.org_id, GREATEST(d.last_patch_scan_at, checked.os), checked.third_party,
           now() - ${seconds(PATCH_COMPLIANCE_DEBOUNCE_MS)}, 1
      FROM (SELECT id, org_id, last_patch_scan_at FROM devices
             WHERE NOT EXISTS (SELECT 1 FROM device_patch_compliance c WHERE c.device_id = devices.id)
               AND NOT is_ephemeral AND ${notParkedDeviceCondition(sql.raw('devices.org_id'))}
             ORDER BY id LIMIT ${limit}) d
      LEFT JOIN LATERAL (
        SELECT max(dp.last_checked_at) FILTER (WHERE p.source IN ('microsoft', 'apple', 'linux')) AT TIME ZONE 'UTC' AS os,
               max(dp.last_checked_at) FILTER (WHERE p.source IN ('third_party', 'custom')) AT TIME ZONE 'UTC' AS third_party
          FROM device_patches dp JOIN patches p ON p.id = dp.patch_id
         WHERE dp.device_id = d.id) checked ON true
    ON CONFLICT (device_id) DO NOTHING
    RETURNING device_id`);
  return created.length;
}

/** Devices to judge, with the change number each had when it was claimed. */
export type ClaimedDevices = Map<string, number>;

const isDue = (row: 'c' | 'd') => {
  const [dirtyAt, nextAt] = [sql.raw(`${row}.dirty_at`), sql.raw(`${row}.next_evaluation_at`)];
  return sql`(${dirtyAt} <= now() - ${seconds(PATCH_COMPLIANCE_DEBOUNCE_MS)} OR (${dirtyAt} IS NULL AND ${nextAt} <= now()))`;
};

/**
 * Takes up to `limit` devices that have a change waiting or whose time has come, and
 * leaves them alone for `PATCH_COMPLIANCE_CLAIM_MS`. A result clears that; a failure
 * or a crash does not, so the device is tried again after it.
 *
 * Changes come before devices whose time has come. Partners take turns, and so do the
 * organizations of one partner, each with its oldest first: a change that reaches
 * 30,000 devices must not hold up everybody else's.
 *
 * The turns are given before the rows are locked, so `isDue` is asked again of the
 * locked row: another worker can have taken it in between. An organization brings twice
 * `limit` candidates, which leaves enough when that worker has just locked the first.
 */
export async function claimDueDevices(limit: number): Promise<ClaimedDevices> {
  const rows = await db.execute<{ device_id: string; dirty_seq: string | number }>(sql`
    WITH waiting AS (
      SELECT d.device_id, d.org_id, d.dirty_at IS NULL AS timed, COALESCE(d.dirty_at, d.next_evaluation_at) AS since
        FROM device_patch_compliance d WHERE ${isDue('d')}
    ), of_org AS (
      SELECT w.*, row_number() OVER (PARTITION BY w.timed, w.org_id ORDER BY w.since, w.device_id) AS place
        FROM waiting w
    ), of_partner AS (
      SELECT q.device_id, q.timed, q.since,
             row_number() OVER (PARTITION BY q.timed, o.partner_id ORDER BY q.place, q.since, q.device_id) AS turn
        FROM of_org q JOIN organizations o ON o.id = q.org_id
       WHERE q.place <= ${2 * limit}
    ), due AS (
      SELECT c.device_id FROM device_patch_compliance c JOIN of_partner t ON t.device_id = c.device_id
       WHERE ${isDue('c')}
       ORDER BY t.timed, t.turn, t.since, c.device_id
       LIMIT ${limit}
       FOR NO KEY UPDATE OF c SKIP LOCKED)
    UPDATE device_patch_compliance c
       SET dirty_at = now() + ${seconds(PATCH_COMPLIANCE_CLAIM_MS)}
      FROM due WHERE c.device_id = due.device_id
    RETURNING c.device_id, c.dirty_seq`);
  return new Map(rows.map((row) => [row.device_id, Number(row.dirty_seq)]));
}

/**
 * Stores results of claimed devices. A device that changed since its claim is not
 * written: it keeps its mark and is judged again. So a slow worker cannot put an old
 * result over a newer one, or over the reset of a new install.
 *
 * `last_patch_scan_at` is set after the report that proves the scan is stored
 * (routes/agents/patches.ts), so the row takes it over here if it is later.
 */
export async function storeComplianceResults(
  results: readonly DevicePatchComplianceResult[],
  claimed: ClaimedDevices,
  evaluatedAt: Date,
): Promise<void> {
  if (results.length === 0) return;
  const rows = results.map((r) => ({
    device_id: r.deviceId,
    org_id: r.orgId,
    ring_id: r.ringId,
    os_covered: r.os.covered,
    os_expected: r.os.expected,
    os_due_at: r.os.dueAt,
    os_awaiting: r.os.awaiting,
    third_party_covered: r.thirdParty.covered,
    third_party_expected: r.thirdParty.expected,
    third_party_due_at: r.thirdParty.dueAt,
    third_party_awaiting: r.thirdParty.awaiting,
    exceptions: r.exceptions,
    next_evaluation_at: r.nextEvaluationAt,
    dirty_seq: claimed.get(r.deviceId) ?? -1,
  }));
  await lockComplianceRows(db, results.map((r) => r.deviceId));
  await db.execute(sql`
    UPDATE device_patch_compliance c
       SET ring_id = r.ring_id,
           os_scanned_at = GREATEST(c.os_scanned_at, (SELECT d.last_patch_scan_at FROM devices d WHERE d.id = c.device_id)),
           os_covered = r.os_covered, os_expected = r.os_expected, os_due_at = r.os_due_at, os_awaiting = r.os_awaiting,
           third_party_covered = r.third_party_covered, third_party_expected = r.third_party_expected,
           third_party_due_at = r.third_party_due_at, third_party_awaiting = r.third_party_awaiting,
           exceptions = r.exceptions,
           evaluated_at = ${evaluatedAt.toISOString()}::timestamptz,
           next_evaluation_at = r.next_evaluation_at,
           dirty_at = NULL
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
             device_id uuid, org_id uuid, ring_id uuid,
             os_covered boolean, os_expected integer, os_due_at timestamptz, os_awaiting integer,
             third_party_covered boolean, third_party_expected integer, third_party_due_at timestamptz, third_party_awaiting integer,
             exceptions jsonb, next_evaluation_at timestamptz, dirty_seq bigint)
     WHERE c.device_id = r.device_id AND c.org_id = r.org_id AND c.dirty_seq = r.dirty_seq`);
}
