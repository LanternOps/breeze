/**
 * The scheduler's step for deployments in each device's own maintenance window
 * (`policy_window`, §2.2 of the spec). Once a minute it takes the waiting devices
 * whose next check is due, oldest first. It ends those whose wait is over and
 * those that left the deployment, gives every other one a new check, and hands
 * those with an open window to the start (services/policyWindowStart.ts).
 *
 * Nothing here waits for a row: one that somebody else holds is due again in the
 * next minute. An error never blocks the queue: the rows that it hit are looked
 * at again in 5 minutes. All times are compared by the clock of the database.
 */
import { setImmediate as letOtherWorkRun } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { readDeviceWindows } from '../services/deviceWindows';
import { databaseNow, findingOf, lockDueRows, postpone, setNextChecks, startDueDevices, type DueRow } from '../services/policyWindowStart';
import { captureException } from '../services/sentry';
import { ENDED_BECAUSE } from '../services/softwareDeploymentDeviceExit';
import { NOT_STARTED_IN_ITS_WINDOWS } from '../services/softwareDeploymentWaiting';
import { pgErrorCode } from '../utils/pgErrors';

/** Rows of one round. */
export const DUE_ROWS_PER_ROUND = 500;
/** Rounds of one tick. */
export const MAX_ROUNDS = 4;
/** Devices of one start transaction. */
export const DEVICES_PER_START = 100;
/**
 * No start and no round begins when the step has run for this long. What is left
 * is due, and the oldest in the next minute. Many windows can open at the same
 * minute, and each install takes about twenty statements: a step that runs on for
 * longer would hold up the other schedules. It counts from the begin of the step,
 * so that many due deployments of those cannot keep every device waiting.
 */
export const LAST_BEGIN_AFTER_MS = 40_000;

/** The other two ends of a wait (§4 of the spec). The first one is for a device whose install was queued at least once. */
export const NO_WINDOW_REACHED = 'No maintenance window reached this device in 35 days. The software was not installed.';
export const OPENS_AFTER_THE_WAIT =
  'The next maintenance window of this device opens after the 35 days of this deployment. The software was not installed.';

interface FoundRow extends DueRow {
  waitIsOver: boolean;
  wasQueued: boolean;
  hasWindow: boolean;
  opensTooLate: boolean;
  cancelRequested: boolean;
  decommissioned: boolean;
  moved: boolean;
}

/** Where the next round goes on. Within a tick no row is read twice at the same check time, whatever became of it. */
type Cursor = Pick<DueRow, 'nextCheck' | 'id'>;

/** The due rows, oldest first. Exported for its query plan. */
export const dueRows = (after: Cursor | null, limit: number) => sql`
  SELECT r.id, r.deployment_id AS "deploymentId", r.device_id AS "deviceId", r.retry_count AS attempt,
         r.window_next_check_at::text AS "nextCheck", r.window_wait_until::text AS "waitUntil",
         r.window_wait_until <= clock_timestamp() AS "waitIsOver",
         r.dispatched_at IS NOT NULL AS "wasQueued",
         r.window_opens_at IS NOT NULL AS "hasWindow",
         COALESCE(r.window_opens_at > r.window_wait_until, false) AS "opensTooLate",
         r.cancel_requested_at IS NOT NULL AS "cancelRequested",
         v.status = 'decommissioned' AS decommissioned,
         v.org_id <> d.org_id AS moved
    FROM deployment_results r
    JOIN software_deployments d ON d.id = r.deployment_id
    JOIN devices v ON v.id = r.device_id
   WHERE r.status = 'pending' AND r.window_next_check_at IS NOT NULL AND r.window_wait_until IS NOT NULL
     -- As a subquery it is asked once, so that it can be a bound of the index.
     AND r.window_next_check_at <= (SELECT clock_timestamp())
     ${after ? sql`AND (r.window_next_check_at, r.id) > (${after.nextCheck}::timestamptz, ${after.id}::uuid)` : sql``}
   ORDER BY r.window_next_check_at, r.id
   LIMIT ${limit}`;

interface End {
  row: FoundRow;
  status: 'failed' | 'cancelled';
  message: string | null;
}

/** Why this row ends now, or null. The first text that fits. */
export function endOfWait(row: Omit<FoundRow, keyof DueRow>): Omit<End, 'row'> | null {
  if (row.moved) return { status: 'cancelled', message: ENDED_BECAUSE.moved_org };
  if (row.decommissioned) return { status: 'cancelled', message: ENDED_BECAUSE.decommissioned };
  // A cancel ends a waiting row by itself. Whatever left the request on one, it must not start.
  if (row.cancelRequested) return { status: 'cancelled', message: null };
  if (!row.waitIsOver) return null;
  if (row.wasQueued) return { status: 'failed', message: NOT_STARTED_IN_ITS_WINDOWS };
  if (!row.hasWindow) return { status: 'failed', message: NO_WINDOW_REACHED };
  // A window that was there and never used, for example because the scheduler did not run: the first text says it best.
  return { status: 'failed', message: row.opensTooLate ? OPENS_AFTER_THE_WAIT : NOT_STARTED_IN_ITS_WINDOWS };
}

/** Never the message of the database: it repeats the values of the statement. */
function report(what: string, rows: readonly DueRow[], err: unknown): void {
  const code = pgErrorCode(err);
  const cause = code ?? (err instanceof Error ? err.name : typeof err);
  console.error(`[PolicyWindowStarts] ${what} failed for ${rows.length} devices (${cause}): `
    + rows.slice(0, 10).map(({ id }) => id).join(', ') + (rows.length > 10 ? ', …' : ''));
  captureException(code || !(err instanceof Error) ? new Error(`Policy window starts failed (${cause})`) : err);
}

/** After an error. When even this fails the rows stay due, and the rest of the step goes on. */
async function checkLater(what: string, rows: readonly DueRow[], err: unknown): Promise<void> {
  report(what, rows, err);
  try {
    await postpone(rows);
  } catch (again) {
    report('Moving the next check', rows, again);
  }
}

/** All in one transaction. When that fails, each in its own, so that one bad row does not hold the others. */
async function endRows(ends: readonly End[]): Promise<number> {
  if (ends.length === 0) return 0;
  try {
    return await withSystemDbAccessContext(async () => {
      const locked = new Set((await lockDueRows(ends.map(({ row }) => row))).map(({ id }) => id));
      const written = ends.filter(({ row }) => locked.has(row.id)).map(({ row, status, message }) => ({ id: row.id, status, message }));
      await db.execute(sql`
        UPDATE deployment_results AS r
           SET status = e.status::deployment_status, error_message = e.message, window_next_check_at = NULL,
               completed_at = clock_timestamp() AT TIME ZONE 'UTC'
          FROM jsonb_to_recordset(${JSON.stringify(written)}::jsonb) AS e(id uuid, status text, message text)
         WHERE r.id = e.id`);
      return written.length;
    }, 'policyWindowStarts.end');
  } catch (err) {
    if (ends.length === 1) {
      await checkLater('The end of a wait', [ends[0]!.row], err);
      return 0;
    }
    let ended = 0;
    for (const end of ends) ended += await endRows([end]);
    return ended;
  }
}

/**
 * Gives the rows whose window is not open a new check, and returns those whose
 * window is. After an error each deployment is read by itself, so that one of
 * them does not hold up those of other organizations; what fails then is looked
 * at again in 5 minutes.
 */
async function checkWindows(rows: readonly FoundRow[]): Promise<FoundRow[]> {
  if (rows.length === 0) return [];
  try {
    return await withSystemDbAccessContext(async () => {
      const now = await databaseNow();
      const windows = await readDeviceWindows([...new Set(rows.map(({ deviceId }) => deviceId))], now);
      const findings = new Map(rows.flatMap((row) => {
        const window = windows.get(row.deviceId);
        return window === undefined ? [] : [[row.id, findingOf(window, now)] as const];
      }));
      // Locked only now: the windows of a batch can take half a second.
      const closed = await lockDueRows(rows.filter(({ id }) => findings.has(id) && findings.get(id)!.found !== 'open'));
      await setNextChecks(closed.map(({ id }) => ({ id, finding: findings.get(id)! })));
      return rows.filter(({ id }) => findings.get(id)?.found === 'open');
    }, 'policyWindowStarts.check');
  } catch (err) {
    const deployments = byDeployment(rows);
    if (deployments.length > 1) {
      const open: FoundRow[] = [];
      for (const devices of deployments) open.push(...await checkWindows(devices));
      return open;
    }
    await checkLater('The read of the windows', rows, err);
    return [];
  }
}

/** In the order of the oldest row of each. */
function byDeployment(rows: readonly FoundRow[]): FoundRow[][] {
  const ofDeployment = new Map<string, FoundRow[]>();
  for (const row of rows) ofDeployment.set(row.deploymentId, [...(ofDeployment.get(row.deploymentId) ?? []), row]);
  return [...ofDeployment.values()];
}

/** The devices of one deployment each, at most {@link DEVICES_PER_START}. */
const startsOf = (rows: readonly FoundRow[]): FoundRow[][] => byDeployment(rows).flatMap((all) =>
    Array.from({ length: Math.ceil(all.length / DEVICES_PER_START) }, (_, i) => all.slice(i * DEVICES_PER_START, (i + 1) * DEVICES_PER_START)));

export interface StepReport {
  read: number;
  started: number;
  ended: number;
}

/**
 * One step. Opens its own transactions, so the caller holds none. `between` runs
 * between two starts and two rounds, with nothing held.
 */
export async function runPolicyWindowStep(
  options: { limit?: number; between?: () => Promise<void> } = {},
): Promise<StepReport> {
  const limit = options.limit ?? DUE_ROWS_PER_ROUND;
  const total: StepReport = { read: 0, started: 0, ended: 0 };
  // A monotonic clock, compared only with itself.
  const begun = performance.now();
  const isLate = () => performance.now() - begun >= LAST_BEGIN_AFTER_MS;
  let after: Cursor | null = null;
  for (let round = 0; round < MAX_ROUNDS && !isLate(); round++) {
    const rows: FoundRow[] = Array.from(
      await withSystemDbAccessContext(() => db.execute<FoundRow & Record<string, unknown>>(dueRows(after, limit)), 'policyWindowStarts.read'),
    );
    if (rows.length === 0) break;
    total.read += rows.length;
    after = rows.at(-1)!;

    const ends: End[] = [];
    const waiting: FoundRow[] = [];
    for (const row of rows) {
      const end = endOfWait(row);
      if (end) ends.push({ row, ...end });
      else waiting.push(row);
    }
    total.ended += await endRows(ends);
    for (const devices of startsOf(await checkWindows(waiting))) {
      if (isLate()) break;
      try {
        const { started, ended } = await startDueDevices(devices[0]!.deploymentId, devices);
        total.started += started;
        total.ended += ended;
      } catch (err) {
        await checkLater(`The start of deployment ${devices[0]!.deploymentId}`, devices, err);
      }
      await options.between?.();
    }
    if (rows.length < limit) break;
    // The windows of a batch are computed in one go.
    await letOtherWorkRun();
    await options.between?.();
  }
  if (total.started > 0 || total.ended > 0) {
    console.log(`[PolicyWindowStarts] Step complete: read=${total.read}, started=${total.started}, ended=${total.ended}`);
  }
  return total;
}
