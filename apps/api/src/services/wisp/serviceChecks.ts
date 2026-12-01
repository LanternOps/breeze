/**
 * Wisp W02 (#12956; plan D6, wave map C7 "Stale approval"; R4, R6, R10) — what
 * monitoring says about ONE service on ONE device at the moment a Wisp restart
 * is released.
 *
 * An approval can sit for hours. By the time the release worker claims a
 * `manage_services:restart`, the service may have come back by itself, or the
 * device may have said nothing since. The release worker therefore reads the
 * newest service check for the proposal's (org, device, service) inside the
 * claim transaction, and only a FRESH `stopped` row admits the restart:
 *
 *  - newest fresh row `stopped`  → admit; the command is sent;
 *  - newest fresh row `running`  → refuse, `wisp_service_running`;
 *  - no fresh row, or the newest is `error` / `not_found` → refuse,
 *    `wisp_service_unconfirmed`. `error` is an inspection failure (the service
 *    may be running) and `not_found` says nothing about a stopped service, so
 *    neither is evidence either way (R4). Fail closed: only positive `stopped`
 *    evidence admits a restart.
 *
 * ## Clock (R4)
 *
 * `service_process_check_results."timestamp"` is `timestamp WITHOUT time zone`
 * holding the server's ingestion time in UTC. It is read as
 * `(r."timestamp" AT TIME ZONE 'UTC')` and compared with `now()` in SQL, so the
 * answer does not depend on the session time zone or on a JavaScript clock.
 *
 * ## Service-name rule (R6)
 *
 * One rule for the guard, the release check and the watch:
 * `wispServiceNameRule` (`effectIdentity.ts`) — case-insensitive on a `windows`
 * device, exact on `macos`/`linux`. The device's `os_type` is read here, in the
 * same transaction; a device that is gone, ephemeral, or not in the org yields
 * no sample at all (→ unconfirmed).
 *
 * ## Index use
 *
 * The table keeps every check of every device for the retention period (a
 * busy device: ~10 services × one row a minute × 14 days ≈ 200k rows). The
 * only index that orders one service's rows is
 * `(device_id, name, "timestamp")`, and a predicate on `lower(r.name)` cannot
 * use it: Postgres would fetch and sort every row the device has kept, under a
 * 2 s timeout, on every retry. So:
 *  - the rows are always read by EXACT stored name; on the case-insensitive
 *    rule the device's stored names are resolved first by a loose index scan
 *    over `(device_id, name)` ({@link wispMatchedNamesCte}, cost ~ the number
 *    of distinct names), then matched with `lower()` on that small set;
 *  - only the freshness window is read: a row older than
 *    `now() - SWEEP_PROBE_FRESHNESS_MS` cannot change the decision (with no
 *    fresh row the answer is already `wisp_service_unconfirmed`). The bound is
 *    on the raw column, `r."timestamp" >= (now() - …) AT TIME ZONE 'UTC'`,
 *    which is exactly `(r."timestamp" AT TIME ZONE 'UTC') >= now() - …` (the
 *    conversion is a bijection that keeps order) but is an index range. The
 *    right-hand side is computed once in a MATERIALIZED CTE (`wisp_window`;
 *    an inlined CTE would put the expression back) and the row
 *    qual compares with that column: under forced row-level security the
 *    index applies only leakproof quals ahead of the policy, and `now()`,
 *    interval arithmetic and `timezone()` are not leakproof.
 *
 * ## Bounded (R10)
 *
 * The read runs under `statement_timeout` = {@link WISP_SERVICE_CHECK_TIMEOUT_MS}
 * (never widening a stricter caller), restored as soon as it finishes so the
 * terminal write that may follow is not bounded by it. A timeout raises
 * SQLSTATE 57014 and is NOT caught: it aborts the caller's transaction, which
 * rolls the claim back with it, so the intent stays `approved` and the job's
 * retry claims it again.
 *
 * ## Tenancy and DB context
 *
 * PRECONDITION: the caller holds a SYSTEM DB transaction (the release worker's
 * claim transaction). This module opens none: a nested context would take a
 * second pooled connection. Under system scope RLS passes everything, so the
 * `org_id` predicate on BOTH sides of the `devices` join is the isolation.
 * Ephemeral (Quick Support) enrolments are excluded, as in
 * `sweepSubjectProbe.ts`.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  WISP_SERVICE_RUNNING_ERROR_CODE,
  WISP_SERVICE_UNCONFIRMED_ERROR_CODE,
} from '@breeze/shared';

// Late-bound namespace import, so a test's `vi.mock('../../db')` is observed.
import * as dbModule from '../../db';
import { tightenStatementTimeout } from '../../db/lockTimeout';
import { SWEEP_PROBE_FRESHNESS_MS } from '../aiAgents/sweepSubjectProbe';
import { wispCanonicalServiceName, wispServiceNameRule, type WispNameRule } from './effectIdentity';

/** The read's statement timeout (plan D6). */
export const WISP_SERVICE_CHECK_TIMEOUT_MS = 2_000;

/** `check_result_status` (the column's enum). */
export type WispServiceCheckStatus = 'running' | 'stopped' | 'not_found' | 'error';

export interface WispServiceSample {
  status: WispServiceCheckStatus;
  /** `(r."timestamp" AT TIME ZONE 'UTC') >= now() - SWEEP_PROBE_FRESHNESS_MS`, computed in SQL. */
  fresh: boolean;
  /** The rule the name was matched under (from the device's `os_type`). */
  nameRule: WispNameRule;
}

type OsType = 'windows' | 'macos' | 'linux';

/**
 * The CTEs `wisp_names(name)`: the stored names of one device's check rows
 * that match a service name under a rule. The statement must open with
 * `WITH RECURSIVE ${wispMatchedNamesCte(...)}` (other CTEs may follow).
 *
 *  - `exact`: the one name, as given (`r.name = n.name` is then the plain
 *    equality the exact rule always was).
 *  - `case_insensitive`: a loose index scan over `(device_id, name)` — each
 *    step is `name > previous ORDER BY name LIMIT 1` within the device, one
 *    index probe per distinct name, whatever the row count — and the names
 *    whose `lower()` equals the canonical name's `lower()`. The scan reads
 *    names only; every row read that follows pins the org, the watch type and
 *    the non-ephemeral device itself.
 *
 * Callers join `wisp_names n` and read `r.name = n.name`, which with
 * `r.device_id = $device` is an equality prefix of
 * `(device_id, name, "timestamp")`.
 */
export function wispMatchedNamesCte(deviceId: string, serviceName: string, rule: WispNameRule): SQL {
  const name = wispCanonicalServiceName(serviceName, rule);
  if (rule === 'exact') {
    return sql`wisp_names(name) AS (SELECT CAST(${name} AS varchar))`;
  }
  return sql`wisp_stored_names(name) AS (
      (SELECT r.name FROM service_process_check_results r
        WHERE r.device_id = ${deviceId} ORDER BY r.name LIMIT 1)
      UNION ALL
      SELECT (SELECT r.name FROM service_process_check_results r
               WHERE r.device_id = ${deviceId} AND r.name > s.name ORDER BY r.name LIMIT 1)
        FROM wisp_stored_names s
       WHERE s.name IS NOT NULL
    ),
    wisp_names(name) AS (
      SELECT s.name FROM wisp_stored_names s WHERE s.name IS NOT NULL AND lower(s.name) = lower(${name})
    )`;
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

/**
 * The newest `watch_type = 'service'` check result for (org, device, service)
 * inside the freshness window, or null when the device is not a live
 * non-ephemeral device of the org or has no such row in the window (both →
 * unconfirmed). See the module header for the rule, the clock, the index use
 * and the bound.
 */
export async function readNewestServiceSample(input: {
  orgId: string;
  deviceId: string;
  serviceName: string;
}): Promise<WispServiceSample | null> {
  const db = dbModule.db as unknown as { execute(q: unknown): Promise<unknown> };

  const priorMs = await tightenStatementTimeout(db, WISP_SERVICE_CHECK_TIMEOUT_MS);
  if (priorMs === null) {
    // The bound is already in force, but the caller's value cannot be put back.
    // A fault, not a refusal: the claim rolls back and the job retries.
    throw new Error('readNewestServiceSample: could not read statement_timeout to restore it');
  }

  const [device] = rowsOf<{ os_type: OsType }>(await db.execute(sql`
    SELECT d.os_type
    FROM devices d
    WHERE d.id = ${input.deviceId}
      AND d.org_id = ${input.orgId}
      AND d.is_ephemeral = false
  `));

  let sample: WispServiceSample | null = null;
  if (device) {
    const nameRule = wispServiceNameRule(device.os_type);
    const freshnessSecs = SWEEP_PROBE_FRESHNESS_MS / 1000;
    // Per matched stored name, the newest row inside the freshness window (an
    // index range on (device_id, name, "timestamp"), read backwards); then the
    // newest of those. The same order at both levels, so the answer is the
    // newest row across every matched name.
    const [row] = rowsOf<{ status: WispServiceCheckStatus; fresh: boolean }>(await db.execute(sql`
      WITH RECURSIVE ${wispMatchedNamesCte(input.deviceId, input.serviceName, nameRule)},
      -- The window's start on the raw column's scale, computed once (see
      -- header); MATERIALIZED, or Postgres inlines it back into the row qual.
      wisp_window(since) AS MATERIALIZED (
        SELECT (now() - make_interval(secs => ${freshnessSecs}::double precision)) AT TIME ZONE 'UTC'
      )
      SELECT x.status, x.fresh
      FROM wisp_names n
      CROSS JOIN wisp_window win
      CROSS JOIN LATERAL (
        SELECT r.status, r."timestamp", r.id,
               (r."timestamp" AT TIME ZONE 'UTC') >= now() - make_interval(secs => ${freshnessSecs}::double precision) AS fresh
        FROM service_process_check_results r
        JOIN devices d ON d.id = r.device_id
        WHERE r.org_id = ${input.orgId}
          AND d.org_id = ${input.orgId}
          AND r.device_id = ${input.deviceId}
          AND d.is_ephemeral = false
          AND r.watch_type = 'service'
          AND r.name = n.name
          AND r."timestamp" >= win.since
        -- A tie on ingestion time (one heartbeat batch) never prefers 'stopped'.
        ORDER BY r."timestamp" DESC, (r.status = 'stopped') ASC, r.id DESC
        LIMIT 1
      ) x
      ORDER BY x."timestamp" DESC, (x.status = 'stopped') ASC, x.id DESC
      LIMIT 1
    `));
    if (row) sample = { status: row.status, fresh: row.fresh === true, nameRule };
  }

  // Restore before anything else runs in the caller's transaction. One
  // parameterless `SET LOCAL` (no function, no bind round trip), the same
  // restore `withFilterStatementTimeout` uses; `priorMs` is an integer that
  // `readPriorMs` range-checked, so the literal cannot carry anything else.
  if (priorMs === 0 || priorMs > WISP_SERVICE_CHECK_TIMEOUT_MS) {
    await db.execute(sql.raw(`SET LOCAL statement_timeout = ${priorMs}`));
  }
  return sample;
}

export type WispRestartReleaseDecision =
  | { admit: true }
  | {
    admit: false;
    errorCode: typeof WISP_SERVICE_RUNNING_ERROR_CODE | typeof WISP_SERVICE_UNCONFIRMED_ERROR_CODE;
  };

/**
 * Whether a Wisp restart may be sent, from the newest sample. Only a fresh
 * `stopped` row admits; a fresh `running` row is `wisp_service_running`;
 * everything else (no row, a stale row, `error`, `not_found`) is
 * `wisp_service_unconfirmed`.
 */
export function decideWispRestartRelease(sample: WispServiceSample | null): WispRestartReleaseDecision {
  if (!sample || !sample.fresh) return { admit: false, errorCode: WISP_SERVICE_UNCONFIRMED_ERROR_CODE };
  if (sample.status === 'stopped') return { admit: true };
  if (sample.status === 'running') return { admit: false, errorCode: WISP_SERVICE_RUNNING_ERROR_CODE };
  return { admit: false, errorCode: WISP_SERVICE_UNCONFIRMED_ERROR_CODE };
}
