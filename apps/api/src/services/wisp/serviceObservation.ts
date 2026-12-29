/**
 * Wisp autonomy ladder W03b (#12956; plan D6 "Observation", B12; wave map C11
 * term 15) — "recently observed down": whether the service an unattended
 * restart names was last seen stopped, recently enough, and not already being
 * restarted by the agent itself.
 *
 * ONE statement on the caller's executor (the decision's or the claim's
 * transaction), under a 2 s statement timeout restored before returning. It
 * reads, for the device's stored check names that match the proposal's name
 * under the device's rule (`wispMatchedNamesCte`, the SQL form of
 * `wispServiceNamesMatch`), the two newest `watch_type = 'service'` rows of
 * the device in the org (org pinned on the row and on the device,
 * non-ephemeral). Process rows are never read.
 *
 * The reading admits a restart only when, in this order:
 *  - there is a row, and the session zone's UTC offset did not change across
 *    the span read (otherwise the column cannot be compared): else `none`;
 *  - the two newest rows do not share a timestamp with differing statuses or
 *    with either one carrying an automatic-restart flag: else `tie`;
 *  - the newest is `stopped`: else `not_stopped`;
 *  - the newest carries no automatic-restart flag (attempted or succeeded):
 *    else `auto_restart`;
 *  - its age is from −60 s to 600 s inclusive: else `future` / `stale`.
 *
 * **Clock and frame.** `service_process_check_results."timestamp"` is
 * `timestamp without time zone` in the session's wall clock, so the age is
 * taken in that frame: `CAST(clock_timestamp() AS timestamp) - "timestamp"`.
 * `clock_timestamp()`, not `now()`: inside a long claim transaction `now()` is
 * the transaction's start. The window is judged on the EXACT interval in the
 * statement ({@link wispObservationWindowSql}): inclusive at exactly −60 s and
 * 600 s, so a row 600.000001 s old is stale. Only the age returned for display
 * is rounded down to whole seconds.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db as ambientDb, type Database } from '../../db';
import { tightenStatementTimeout } from '../../db/lockTimeout';
import { wispServiceNameRule } from './serviceNames';
import { wispMatchedNamesCte, wispZoneSteadySql, WISP_SERVICE_CHECK_TIMEOUT_MS, WISP_ZONE_SHIFT_MARGIN_SECONDS } from './serviceChecks';

/** A reading older than this many seconds (exactly) is stale. */
export const WISP_OBSERVATION_MAX_AGE_SECONDS = 600;
/** A reading more than this many seconds (exactly) ahead of the database clock is from the future. */
export const WISP_OBSERVATION_MAX_FUTURE_SECONDS = 60;

export type WispObservationRefusal =
  | 'observation:none'
  | 'observation:not_stopped'
  | 'observation:stale'
  | 'observation:future'
  | 'observation:auto_restart'
  | 'observation:tie';

export type WispServiceObservation =
  | {
      ok: true;
      /** The newest reading's stored time (wall clock, no zone), as Postgres text. */
      checkedAt: string;
      status: 'stopped';
      /** Whole seconds between the reading and the database clock, rounded down, for display (negative: ahead). */
      ageSeconds: number;
    }
  | { ok: false; reason: WispObservationRefusal };

interface ObservationRow {
  steady: boolean;
  first_status: string | null;
  first_at: string | null;
  first_flag: boolean | null;
  first_age: number | string | null;
  /** The statement's window judgment on the exact interval ({@link wispObservationWindowSql}). */
  first_window: 'ok' | 'stale' | 'future' | null;
  second_status: string | null;
  second_at: string | null;
  second_flag: boolean | null;
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

/**
 * The window judgment on a reading's exact age (the database clock minus the
 * reading's time, an interval in the column's frame): `'stale'` when older
 * than 600 s, `'future'` when more than 60 s ahead, else `'ok'`. Both bounds
 * are inclusive and exact. Exported for the boundary test.
 */
export function wispObservationWindowSql(age: SQL): SQL {
  return sql`(CASE
    WHEN ${age} > make_interval(secs => ${WISP_OBSERVATION_MAX_AGE_SECONDS}::double precision) THEN 'stale'
    WHEN ${age} < make_interval(secs => ${-WISP_OBSERVATION_MAX_FUTURE_SECONDS}::double precision) THEN 'future'
    ELSE 'ok' END)`;
}

/** The pure judgment over the statement's answer (exported for the unit test). */
export function judgeWispObservation(row: ObservationRow | undefined): WispServiceObservation {
  if (!row || row.steady !== true || row.first_status === null || row.first_at === null) {
    return { ok: false, reason: 'observation:none' };
  }
  if (
    row.second_at !== null
    && row.second_at === row.first_at
    && (row.second_status !== row.first_status || row.first_flag === true || row.second_flag === true)
  ) {
    return { ok: false, reason: 'observation:tie' };
  }
  if (row.first_status !== 'stopped') return { ok: false, reason: 'observation:not_stopped' };
  if (row.first_flag === true) return { ok: false, reason: 'observation:auto_restart' };
  if (row.first_window === 'future') return { ok: false, reason: 'observation:future' };
  if (row.first_window === 'stale') return { ok: false, reason: 'observation:stale' };
  const age = Number(row.first_age);
  if (row.first_window !== 'ok' || !Number.isFinite(age)) return { ok: false, reason: 'observation:none' };
  return { ok: true, checkedAt: row.first_at, status: 'stopped', ageSeconds: age };
}

/**
 * The observation for one proposed restart. Throws on a read fault (including
 * the 2 s timeout); the caller treats a throw as a fault, never a refusal.
 */
export async function readWispServiceObservation(
  input: { orgId: string; deviceId: string; serviceName: string; osType: 'windows' | 'macos' | 'linux' | null },
  executor: Database = ambientDb,
): Promise<WispServiceObservation> {
  const exec = executor as unknown as { execute(q: unknown): Promise<unknown> };
  const rule = wispServiceNameRule(input.osType);

  const priorMs = await tightenStatementTimeout(exec, WISP_SERVICE_CHECK_TIMEOUT_MS);
  if (priorMs === null) {
    throw new Error('readWispServiceObservation: could not read statement_timeout to restore it');
  }

  // Per matched stored name, its two newest service rows (one ordered probe of
  // (device_id, name, "timestamp") each); then the two newest of those. The
  // zone check spans from the oldest admissible reading (less the zone-shift
  // margin) to the read: across an offset change the column cannot order rows.
  const [row] = rowsOf<ObservationRow>(await exec.execute(sql`
    WITH RECURSIVE ${wispMatchedNamesCte(input.deviceId, input.serviceName, rule)},
    -- ONE reading of the clock: clock_timestamp() changes on every call, and
    -- the zone check compares two spans that must share their endpoints.
    wisp_clock(ts) AS MATERIALIZED (SELECT clock_timestamp()),
    wisp_now(at, steady) AS MATERIALIZED (
      SELECT CAST(c.ts AS timestamp),
             ${wispZoneSteadySql(
               sql`(c.ts - make_interval(secs => ${WISP_OBSERVATION_MAX_AGE_SECONDS + WISP_ZONE_SHIFT_MARGIN_SECONDS}::double precision))`,
               sql`c.ts`,
             )}
        FROM wisp_clock c
    ),
    newest AS (
      SELECT x.status::text AS status, x."timestamp" AS at, x.id, x.flag
        FROM wisp_names n
        CROSS JOIN LATERAL (
          SELECT r.status, r."timestamp", r.id,
                 (r.auto_restart_attempted IS TRUE OR r.auto_restart_succeeded IS TRUE) AS flag
            FROM service_process_check_results r
            JOIN devices d ON d.id = r.device_id
           WHERE r.device_id = ${input.deviceId}
             AND r.org_id = ${input.orgId}
             AND d.org_id = ${input.orgId}
             AND d.is_ephemeral = false
             AND r.watch_type = 'service'
             AND r.name = n.name
           ORDER BY r."timestamp" DESC, r.id DESC
           LIMIT 2
        ) x
       ORDER BY x."timestamp" DESC, x.id DESC
       LIMIT 2
    ),
    ranked AS (
      SELECT nw.*, row_number() OVER (ORDER BY nw.at DESC, nw.id DESC) AS rn FROM newest nw
    )
    SELECT w.steady,
           f.status AS first_status, f.at::text AS first_at, f.flag AS first_flag,
           floor(extract(epoch FROM (w.at - f.at)))::bigint AS first_age,
           ${wispObservationWindowSql(sql`(w.at - f.at)`)} AS first_window,
           s.status AS second_status, s.at::text AS second_at, s.flag AS second_flag
      FROM wisp_now w
      LEFT JOIN ranked f ON f.rn = 1
      LEFT JOIN ranked s ON s.rn = 2
  `));

  // Restore before anything else runs in the caller's transaction (the same
  // parameterless SET LOCAL readNewestServiceSample uses; priorMs is a
  // range-checked integer).
  if (priorMs === 0 || priorMs > WISP_SERVICE_CHECK_TIMEOUT_MS) {
    await exec.execute(sql.raw(`SET LOCAL statement_timeout = ${priorMs}`));
  }
  return judgeWispObservation(row);
}
