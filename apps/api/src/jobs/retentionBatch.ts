/**
 * Shared batching primitives for the retention sweepers.
 *
 * WHY THIS EXISTS
 * ---------------
 * A retention job that issues one unbounded `DELETE ... WHERE ts < cutoff`
 * holds a pooled connection — and the row locks it takes — for the entire
 * delete. On a large fleet, or on the first run after a backlog, that is a
 * multi-minute statement on a table the agent write path is concurrently
 * inserting into. `jobs/scheduleRegistry.ts` documents that exact failure mode.
 *
 * ONE TRANSACTION PER BATCH — THE POINT OF THE WHOLE EXERCISE
 * -----------------------------------------------------------
 * Batching alone does NOT fix that. `withDbAccessContext` opens a real Postgres
 * transaction (`db/index.ts`), and it early-returns when a context store is
 * already open — so a loop wrapped in one outer `withSystemDbAccessContext`
 * runs every batch inside a single transaction, holding every lock until the
 * last one commits. That is strictly worse than the unbounded DELETE it
 * replaced: same lock duration, more round trips, xmin pinned longer.
 *
 * So `pruneInCtidBatches` escapes any ambient context and opens a FRESH system
 * context per batch. Each batch commits on its own, releasing its locks and its
 * pooled connection before the next begins. Callers must NOT wrap the loop in a
 * context of their own. This mirrors `softwareRemediationRequestCleanup`, which
 * documents the same LOCK DURATION reasoning.
 *
 * PACING
 * ------
 * Short transactions still add up: batches run back to back keep one connection
 * and the disk busy for the whole sweep. A sweeper of a large table passes
 * `pauseMs` to wait between batches, with no transaction open and no pooled
 * connection held, and `maxRunMs` to end the run after a time budget. A run
 * that ends early loses nothing: every batch has committed and the next run
 * selects whatever still matches (#14166).
 *
 * CUTOFFS ARE ISO STRINGS, NOT `Date`
 * -----------------------------------
 * postgres-js does not coerce a JS `Date` in template-literal params — callers
 * pass `date.toISOString()`. That is byte-identical to what Drizzle's own
 * encoder emits: `PgTimestamp.mapToDriverValue` is `value.toISOString()` for
 * both column flavours in use here. Postgres discards the offset coercing to
 * `timestamp without time zone` and honours it for `timestamptz`. Callers
 * against a `timestamptz` column still cast explicitly (`${cutoff}::timestamptz`)
 * to keep the intent readable. Against a `timestamp WITHOUT time zone` column
 * holding UTC wall time, compare with `utcWallTime(cutoff)` so the comparison
 * does not depend on the connection's `TimeZone`.
 *
 * REPORT FIRST
 * ------------
 * A new retention target ships counting, not deleting (#4342): its
 * `<NAME>_RETENTION_ENFORCE` flag defaults to false, so the job publishes how
 * many rows it WOULD remove and an operator reads that before turning deletion
 * on. Four operational-telemetry targets have since moved to enforce by
 * default (`RETENTION_ENFORCE_BY_DEFAULT_FLAGS` in `config/validate.ts`,
 * pinned by `retentionEnforceDefaults.test.ts`). `countEligibleRows` is that count. It is capped at `cap + 1` rows
 * (`SELECT count(*) FROM (SELECT 1 … LIMIT cap + 1)`), so a multi-year backlog
 * never turns a nightly report into a full-table count; the caller passes the
 * same `batchSize * maxBatches` an enforce run could remove, so "capped" means
 * "one enforce run would not drain this". `retentionEnforceFromEnv`
 * reads the flag: unset or empty takes the code default, `true`/`1` enforces,
 * `false`/`0` reports, and anything else reports with a warning.
 *
 * The row cap bounds how many rows match, not how long finding them takes: a
 * predicate with no supporting index can visit far more rows than it returns.
 * `countEligibleRowsBounded` adds a statement timeout and reports a timeout as
 * `timedOut` instead of throwing (#4342 W6.c report-only targets).
 */

import { SQL, sql } from 'drizzle-orm';

import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import { tightenStatementTimeout } from '../db/lockTimeout';
import { extractRowCount } from '../db/rowCount';
import { captureMessage } from '../services/sentry';
import { pgErrorCode } from '../utils/pgErrors';

/**
 * A table name cannot be a bound parameter, so it is the one value that reaches
 * the statement as raw SQL. Every caller passes a hardcoded literal; this guard
 * makes that contract enforced rather than merely intended.
 */
const BARE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export interface BatchedPruneResult {
  /** Rows removed across every batch this run. */
  deleted: number;
  /** Statements issued. Equals `maxBatches` exactly when the cap was hit. */
  batches: number;
  /**
   * The sweep stopped (batch cap, or `stoppedBy`) while the final batch was
   * still full, so rows almost certainly remain. A point-in-time inference, not a guarantee:
   * the last batch could have exactly drained the table, which is why the
   * second conjunct exists — a cap reached on a SHORT batch is a clean drain,
   * not a backlog, and must not raise a nightly false alarm.
   */
  hasMore: boolean;
  /**
   * Set when a full batch was followed by an early stop for a reason other than
   * the batch cap: the run's time budget (`maxRunMs`) or its `signal`.
   * `hasMore` is then true.
   */
  stoppedBy?: 'time_budget' | 'shutdown';
  /** Mean time per batch, pauses excluded. Set when the time budget ended the run. */
  avgBatchMs?: number;
}

/** Pacing of one batched sweep. Leave everything out to run batches back to back. */
export interface BatchPacing {
  /** Wait between batches, holding no connection. */
  pauseMs?: number;
  /** Start no further batch once this much time has passed. One batch always runs. */
  maxRunMs?: number;
  /** Aborting it ends the sweep after the batch in flight, cutting a pause short. */
  signal?: AbortSignal;
}

/**
 * Read a positive integer knob from the environment, falling back (loudly) on
 * anything unusable. Zero and negatives are misconfiguration, not a request for
 * a zero-sized batch, so they fall back rather than clamp.
 */
export function parsePositiveIntEnv(logPrefix: string, name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(`${logPrefix} Invalid ${name}="${raw}", using default ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * Read a whole-number knob that must lie in `min..max`. Unset or empty takes
 * the default. Anything that is not plain digits, or is below `min`, warns and
 * takes the default; a value above `max` is lowered to it with a warning.
 *
 * Stricter than `parsePositiveIntEnv`, whose `parseInt` reads `1e4` as 1 and
 * `10k` as 10: with a pause between batches, a batch size of 1 is a job that
 * deletes next to nothing.
 */
export function parseBoundedIntEnv(
  logPrefix: string,
  name: string,
  fallback: number,
  { min, max }: { min: number; max: number },
): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(parsed >= min)) {
    console.warn(`${logPrefix} Invalid ${name}="${raw}" (expected a whole number from ${min} to ${max}), using default ${fallback}`);
    return fallback;
  }
  if (parsed > max) {
    console.warn(`${logPrefix} ${name}="${raw}" is above the maximum; using ${max}`);
    return max;
  }
  return parsed;
}

/**
 * Bounds for the pacing knobs of a paced sweep. The batch ceiling keeps one
 * transaction short; the pause ceiling keeps a run from mostly waiting.
 */
export const PACING_BOUNDS = {
  batchSize: { min: 1, max: 100_000 },
  maxBatches: { min: 1, max: 100_000 },
  pauseMs: { min: 0, max: 60_000 },
} as const;

/**
 * Resolve a retention window, falling back on anything that is not a usable
 * positive number rather than clamping it.
 *
 * The distinction is load-bearing in two ways (same rationale as
 * `deviceMetricsRetention.resolveRetentionDays`):
 *
 *  - `parseInt('nonsense', 10)` is NaN, and NaN survives `Math.min`/`Math.max`
 *    untouched — a clamp alone would carry it into the cutoff, where
 *    `new Date(NaN).toISOString()` throws RangeError on every single run.
 *  - `0` and negatives read as "no retention"/misconfiguration. Clamping those
 *    to the 1-day floor would silently prune almost the entire table on the
 *    next run, so they must fall back instead.
 *
 * A value ABOVE `maxDays` is capped rather than rejected, but says so: a
 * self-hosted deployment asking for 1095 days of change log and silently
 * getting 365 loses two years of history on the first run after upgrade, and
 * the only way anyone finds out is this line.
 */
export function resolveRetentionDays(
  raw: string | number | undefined,
  fallback: number,
  maxDays: number,
  logPrefix?: string,
): number {
  // Accepts both flavours on purpose: the env knob arrives as a string and the
  // BullMQ job payload as a number, and both need the identical guard. Routing
  // job data through a stringify/re-parse round trip just to reuse this would
  // be the kind of seam where one path quietly loses the NaN check.
  const parsed = typeof raw === 'number' ? Math.trunc(raw) : Number.parseInt(raw || '', 10);
  const chosen = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  if (logPrefix && chosen > maxDays) {
    console.warn(
      `${logPrefix} Configured retention of ${chosen} days exceeds the ${maxDays}-day cap; using ${maxDays}. ` +
      'Data older than the cap WILL be deleted.',
    );
  }
  return Math.min(maxDays, Math.max(1, chosen));
}

/**
 * The longest window a cutoff is computed for: 1,000 years.
 *
 * Not a policy cap. No row the product holds is older than this, so a cutoff
 * this far back deletes exactly the rows a longer window would (none). It
 * exists because a cutoff must stay a valid date: past about 100 million days
 * `new Date(...)` is invalid and `toISOString()` throws, and Postgres rejects
 * years before 4713 BC. A sweeper whose job may lengthen its window passes
 * `Math.max(serverDays, REPRESENTABLE_RETENTION_DAYS)` as the cap.
 */
export const REPRESENTABLE_RETENTION_DAYS = 365_000;

/**
 * The retention window a sweeper uses for one queued job.
 *
 * The window belongs to the server (its env knob or code default, already
 * resolved into `serverDays`), not to the job: the scheduler enqueues the
 * server value, and a job that asks for a SHORTER window, or for zero, a
 * negative or a non-numeric value, gets the server window. A job may ask for
 * a LONGER window (keeping more is always safe), capped at `maxDays`.
 */
export function jobRetentionDays(requested: unknown, serverDays: number, maxDays: number): number {
  // A numeric string reads as resolveRetentionDays reads it, so a job that
  // passed one keeps the window it had before this helper existed.
  const value = typeof requested === 'string' ? Number.parseInt(requested, 10) : requested;
  if (typeof value !== 'number' || !Number.isFinite(value)) return serverDays;
  const days = Math.trunc(value);
  return days > serverDays ? Math.min(days, maxDays) : serverDays;
}

/**
 * A batch bound (`batchSize` or `maxBatches`) for one queued job: the server
 * value, or a smaller positive integer the job asks for. A job can make a run
 * smaller, never larger.
 */
export function jobBatchBound(requested: unknown, serverValue: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return serverValue;
  const value = Math.trunc(requested);
  return value >= 1 ? Math.min(value, serverValue) : serverValue;
}

/**
 * `(${iso}::timestamptz AT TIME ZONE 'UTC')` — the cutoff as UTC wall time,
 * for comparing against a `timestamp WITHOUT time zone` column that holds UTC.
 *
 * Comparing a tz-less column directly against `${iso}::timestamptz` converts
 * the COLUMN using the connection's `TimeZone`, so a non-UTC session shifts the
 * cutoff by hours. A bare `${iso}::timestamp` cast is correct only while every
 * caller passes a `Z`-suffixed string (it drops any offset rather than
 * honouring it); this helper honours the offset and needs no such convention.
 * (Rows written by `defaultNow()` are stored in the session `TimeZone`, which
 * is UTC on every Breeze deployment — the same assumption as
 * `jobs/scheduleRegistry.ts`.)
 */
export function utcWallTime(iso: string): SQL {
  return sql`(${iso}::timestamptz AT TIME ZONE 'UTC')`;
}

/**
 * Read a retention job's `<NAME>_RETENTION_ENFORCE` flag.
 *
 * `true`/`1` → true and `false`/`0` → false (trimmed, case-insensitive). Unset
 * or empty → `codeDefault`: compose maps every knob as `${VAR:-}`, so an
 * unconfigured deployment hands the process an empty string, and that must mean
 * "not configured", never "enforce".
 *
 * Anything else (`yes`, `on`, `enforce`, a typo) warns and returns FALSE,
 * regardless of `codeDefault`. Deletion cannot be undone, so an ambiguous value
 * fails toward counting: an operator who wrote `ENFORCE=no` against a default of
 * `true` meant off, and one who wrote `ENFORCE=yes` against `false` loses one
 * night of deletion and a warning tells them why.
 */
export function retentionEnforceFromEnv(logPrefix: string, name: string, codeDefault: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return codeDefault;
  const value = raw.trim().toLowerCase();
  if (value === '') return codeDefault;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  console.warn(
    `${logPrefix} Unrecognised ${name}="${raw}" (expected true/1 or false/0); ` +
    'running REPORT-ONLY — nothing will be deleted.',
  );
  return false;
}

/**
 * Run `fn` in a FRESH system DB access context, escaping any ambient one.
 *
 * The escape is not optional: `withDbAccessContext` early-returns when a
 * context store already exists, so nesting would silently reuse the caller's
 * transaction and defeat per-batch commits.
 */
function inFreshSystemContext<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

/**
 * Delete rows matching `where` from `table` in bounded `ctid` batches, each in
 * its own transaction.
 *
 * Stops on the first short batch (nothing eligible left at select time) or when
 * `maxBatches` statements have run, whichever comes first. Rows inserted
 * concurrently are deliberately left for the next scheduled run rather than
 * chased inside one sweep.
 *
 * Do NOT call this inside a `withSystemDbAccessContext` — it opens its own, per
 * batch. See the module header.
 *
 * @param table Bare, hardcoded table identifier — never user input.
 * @param where Predicate over that table, e.g. ``sql`"timestamp" < ${cutoff}` ``.
 * @param label Context label, surfaced on held-connection warnings.
 *
 * Pacing (`BatchPacing`) is optional; see PACING in the module header.
 */
export async function pruneInCtidBatches(options: {
  table: string;
  where: SQL;
  batchSize: number;
  maxBatches: number;
  label: string;
} & BatchPacing): Promise<BatchedPruneResult> {
  const { table, where, batchSize, label } = options;
  assertBatchArgs('prune', options);
  assertPacing(table, options);
  const target = sql.raw(table);
  return runCtidBatches(`prune ${table}`, options.maxBatches, batchSize, () =>
    inFreshSystemContext(label, () => db.execute(sql`
      DELETE FROM ${target}
      WHERE ctid IN (
        SELECT ctid
        FROM ${target}
        WHERE ${where}
        LIMIT ${batchSize}
      )
    `)),
    options,
  );
}

/**
 * `pruneInCtidBatches`' twin for a scrub: `UPDATE <table> SET <set>` over
 * bounded `ctid` batches, each in its own fresh system transaction.
 *
 * `where` MUST exclude rows this sweep has already updated (e.g. `AND
 * output_purged_at IS NULL`). Otherwise every batch re-selects the same rows,
 * every batch comes back full, and the sweep spins to `maxBatches` rewriting
 * them — reporting a backlog forever. `deleted` in the result counts rows
 * updated.
 *
 * Do NOT call this inside a `withSystemDbAccessContext`. See the module header.
 */
export async function updateInCtidBatches(options: {
  table: string;
  set: SQL;
  where: SQL;
  batchSize: number;
  maxBatches: number;
  label: string;
}): Promise<BatchedPruneResult> {
  const { table, set, where, batchSize, label } = options;
  assertBatchArgs('update', options);
  const target = sql.raw(table);
  return runCtidBatches(`update ${table}`, options.maxBatches, batchSize, () =>
    inFreshSystemContext(label, () => db.execute(sql`
      UPDATE ${target}
      SET ${set}
      WHERE ctid IN (
        SELECT ctid
        FROM ${target}
        WHERE ${where}
        LIMIT ${batchSize}
      )
    `)),
  );
}

/**
 * Count the rows `where` selects in `table`, bounded at `cap`, in one fresh
 * system context. The report half of REPORT FIRST (module header).
 *
 * Scans at most `cap + 1` matching rows: `capped` is true when more than `cap`
 * are eligible, and `eligible` is then `cap` (the caller logs it as `cap+`).
 * Throws on a missing or non-numeric count rather than reading it as 0 — a
 * report that says "nothing eligible" because the driver returned nothing is
 * evidence for an enforce decision that nobody actually saw.
 */
export async function countEligibleRows(options: {
  table: string;
  where: SQL;
  cap: number;
  label: string;
}): Promise<{ eligible: number; capped: boolean }> {
  const { table, where, cap, label } = options;
  assertCountArgs(table, cap);
  const result = await inFreshSystemContext(label, () => db.execute(cappedCountQuery(table, where, cap)));
  return readEligibleCount(table, cap, result);
}

/** SQLSTATE 57014 `query_canceled`: what `statement_timeout` raises. */
const QUERY_CANCELED = '57014';

export type BoundedEligibleCount =
  | { timedOut: false; eligible: number; capped: boolean }
  | { timedOut: true };

/**
 * `countEligibleRows` with a statement timeout, for a predicate whose cost has
 * no index guarantee (#4342 W6.c). A count still running at
 * `statementTimeoutMs` is cancelled and resolves `{ timedOut: true }`, so a
 * slow count gives up its pooled connection and the caller reports "count
 * unavailable" instead of failing. Any other error still throws.
 *
 * The count runs in a savepoint (`withDbTransaction`) inside the fresh system
 * context, and the catch is outside the savepoint (docs/agents/tenancy-rls.md):
 * the cancelled statement rolls back there and the context commits normally.
 * The timeout is `SET LOCAL` (never widened) inside that savepoint, so it
 * applies to this count and nothing else.
 */
export async function countEligibleRowsBounded(options: {
  table: string;
  where: SQL;
  cap: number;
  label: string;
  statementTimeoutMs: number;
}): Promise<BoundedEligibleCount> {
  const { table, where, cap, label, statementTimeoutMs } = options;
  assertCountArgs(table, cap);
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1) {
    throw new Error(
      `[retentionBatch] Refusing to count "${table}": statementTimeoutMs must be a positive integer, got ${statementTimeoutMs}`,
    );
  }

  return inFreshSystemContext(label, async (): Promise<BoundedEligibleCount> => {
    let result: unknown;
    try {
      result = await withDbTransaction(async () => {
        await tightenStatementTimeout(db, statementTimeoutMs);
        return db.execute(cappedCountQuery(table, where, cap));
      });
    } catch (err) {
      if (pgErrorCode(err) === QUERY_CANCELED) return { timedOut: true };
      throw err;
    }
    return { timedOut: false, ...readEligibleCount(table, cap, result) };
  });
}

function assertCountArgs(table: string, cap: number): void {
  if (!BARE_IDENTIFIER.test(table)) {
    throw new Error(`[retentionBatch] Refusing to count "${table}": table must be a bare SQL identifier`);
  }
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error(`[retentionBatch] Refusing to count "${table}": cap must be a positive integer, got ${cap}`);
  }
}

/** Scans at most `cap + 1` matching rows. `table` is checked by the caller. */
function cappedCountQuery(table: string, where: SQL, cap: number): SQL {
  return sql`
    SELECT count(*)::int AS n
    FROM (
      SELECT 1
      FROM ${sql.raw(table)}
      WHERE ${where}
      LIMIT ${cap + 1}
    ) s
  `;
}

function readEligibleCount(table: string, cap: number, result: unknown): { eligible: number; capped: boolean } {
  const rows: unknown = Array.isArray(result)
    ? result
    : (result as { rows?: unknown } | null | undefined)?.rows;
  const raw = Array.isArray(rows) ? (rows[0] as { n?: unknown } | undefined)?.n : undefined;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`[retentionBatch] Eligible-row count for "${table}" came back unreadable (${JSON.stringify(raw)})`);
  }
  return { eligible: Math.min(n, cap), capped: n > cap };
}

function assertBatchArgs(
  verb: 'prune' | 'update',
  { table, batchSize, maxBatches }: { table: string; batchSize: number; maxBatches: number },
): void {
  if (!BARE_IDENTIFIER.test(table)) {
    throw new Error(`[retentionBatch] Refusing to ${verb} "${table}": table must be a bare SQL identifier`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`[retentionBatch] Refusing to ${verb} "${table}": batchSize must be a positive integer, got ${batchSize}`);
  }
  if (!Number.isInteger(maxBatches) || maxBatches < 1) {
    throw new Error(`[retentionBatch] Refusing to ${verb} "${table}": maxBatches must be a positive integer, got ${maxBatches}`);
  }
}

function assertPacing(table: string, { pauseMs, maxRunMs }: BatchPacing): void {
  if (pauseMs !== undefined && !(Number.isFinite(pauseMs) && pauseMs >= 0)) {
    throw new Error(`[retentionBatch] Refusing to prune "${table}": pauseMs must be zero or more, got ${pauseMs}`);
  }
  if (maxRunMs !== undefined && !(Number.isFinite(maxRunMs) && maxRunMs > 0)) {
    throw new Error(`[retentionBatch] Refusing to prune "${table}": maxRunMs must be positive, got ${maxRunMs}`);
  }
}

/** Wait `ms`, or until `signal` aborts. Never rejects. */
function pauseBetweenBatches(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * The shared loop: run one batch statement at a time until a short batch,
 * `maxBatches`, or a `pacing` limit. A rejected batch propagates immediately — it is never retried
 * here, so a persistent failure cannot spin the loop; the next scheduled run is
 * the retry.
 *
 * Earlier batches have already committed by then, and the thrown error carries
 * no count, so the loop logs what it had already affected before rethrowing:
 * a mid-sweep failure must not delete rows with no record of how many.
 */
async function runCtidBatches(
  what: string,
  maxBatches: number,
  batchSize: number,
  runBatch: () => Promise<unknown>,
  pacing: BatchPacing = {},
): Promise<BatchedPruneResult> {
  const { pauseMs = 0, maxRunMs = Number.POSITIVE_INFINITY, signal } = pacing;
  const startedAt = performance.now();
  let pausedMs = 0;
  let avgBatchMs: number | undefined;
  let stoppedBy: BatchedPruneResult['stoppedBy'];
  let deleted = 0;
  let batches = 0;
  let lastBatchAffected = 0;

  while (batches < maxBatches) {
    // One transaction per batch — see the LOCK DURATION note in the header.
    let result: unknown;
    try {
      result = await runBatch();
    } catch (err) {
      console.error(
        `[retentionBatch] ${what}: batch ${batches + 1} failed after ${batches} committed batch(es) ` +
        `affecting ${deleted} rows; stopping, the remainder is left for the next run`,
      );
      throw err;
    }
    // extractRowCount throws on a null/undefined driver result rather than
    // reading it as "0 rows", which would end the loop early and silently leave
    // old rows behind. (An object carrying neither `count` nor `rowCount` still
    // yields 0 — the guard covers a broken driver, not every broken mock.)
    lastBatchAffected = extractRowCount(result);
    deleted += lastBatchAffected;
    batches += 1;
    if (lastBatchAffected < batchSize || batches >= maxBatches) break;

    // The batch above has committed: nothing is held during the pause.
    const elapsedMs = performance.now() - startedAt;
    if (elapsedMs + pauseMs >= maxRunMs) {
      stoppedBy = 'time_budget';
      avgBatchMs = Math.round((elapsedMs - pausedMs) / batches);
      break;
    }
    if (pauseMs > 0) {
      await pauseBetweenBatches(pauseMs, signal);
      pausedMs += performance.now() - startedAt - elapsedMs;
    }
    if (signal?.aborted) {
      stoppedBy = 'shutdown';
      console.log(
        `[retentionBatch] ${what}: stopped after ${batches} batch(es) affecting ${deleted} rows because the process is ` +
        'shutting down; the remainder is left for the next run',
      );
      break;
    }
  }

  return {
    deleted,
    batches,
    hasMore: lastBatchAffected >= batchSize,
    ...(stoppedBy ? { stoppedBy } : {}),
    ...(avgBatchMs !== undefined ? { avgBatchMs } : {}),
  };
}

/**
 * One Sentry capture per table per hour. `eventLogRetention` calls this INSIDE
 * a per-org loop, so an incident affecting every org would otherwise emit one
 * event per org per nightly run. Mirrors `shouldCaptureHeldContext` in
 * `db/index.ts`. The console line is never throttled — stdout is cheap and the
 * per-org detail is what makes it useful.
 */
const BACKLOG_CAPTURE_WINDOW_MS = 60 * 60 * 1000;
const lastBacklogCapture = new Map<string, number>();

function shouldCaptureBacklog(target: string): boolean {
  const now = Date.now();
  const last = lastBacklogCapture.get(target);
  if (last !== undefined && now - last < BACKLOG_CAPTURE_WINDOW_MS) return false;
  lastBacklogCapture.set(target, now);
  return true;
}

/**
 * Announce a retention backlog on channels someone will actually see.
 *
 * A capped sweep that reports `hasMore` and says nothing is how a table grows
 * unbounded while its retention job reports success every night — so this goes
 * to Sentry as well as stdout, following the `db_context_held_too_long`
 * precedent in `db/index.ts`.
 *
 * This does NOT re-enqueue: the remainder is left for the next scheduled run
 * (the same contract `softwareRemediationRequestCleanup` uses), so a genuinely
 * oversized table drains over several runs instead of one job monopolising a
 * connection. If the warning persists, raise that job's batch-size or
 * max-batches knob.
 *
 * @param target A HARDCODED table name. It becomes the `retentionTarget` Sentry
 *   tag, which is allowlisted only because every caller passes a literal —
 *   never interpolate an id, org, or hostname here.
 * @param detail Optional per-run context (e.g. `org=<uuid>`). Goes to the
 *   console line ONLY, never to Sentry, so unbounded values cannot fork the
 *   issue or leak a tenant id into a tag.
 */
export function warnOnRetentionBacklog(
  logPrefix: string,
  target: string,
  result: BatchedPruneResult,
  detail?: string,
): void {
  // A run cut short by a shutdown says nothing about whether the job keeps up.
  if (!result.hasMore || result.stoppedBy === 'shutdown') return;
  const scope = detail ? `${target} (${detail})` : target;
  const [stop, advice] = result.stoppedBy === 'time_budget'
    ? [
        `Used the run's time budget after ${result.batches} batches averaging ${result.avgBatchMs} ms`,
        'find out why batches are slow (a missing timestamp index, a busy disk) or, if they are fast, shorten the pause',
      ]
    : [`Hit the ${result.batches}-batch cap`, 'raise the batch-size / max-batches limits'];
  const message =
    `${logPrefix} ${stop} on ${scope} with rows still eligible ` +
    `(deleted ${result.deleted} this run); the remainder is left for the next scheduled run. ` +
    `If this repeats, ${advice} for this job.`;
  console.warn(message);
  if (!shouldCaptureBacklog(target)) return;
  try {
    captureMessage(message, {
      eventCode: 'retention_backlog_remaining',
      // Only the bounded table name is tagged; `detail` is deliberately absent.
      tags: { retentionTarget: target },
    });
  } catch (err) {
    // Never let the reporter take down the sweep that just succeeded.
    console.warn(`${logPrefix} Failed to report retention backlog to Sentry:`, err);
  }
}

/**
 * Position of the next run in a bounded follow-up chain, or `null` when the
 * chain has reached `maxFollowUps` and the remainder waits for the next
 * scheduled run.
 *
 * A sweeper that reports `hasMore` may queue one follow-up of itself; each
 * follow-up carries only its position (`followUp`), and the scheduled run is
 * position 0. Anything that is not a non-negative integer counts as 0, so a
 * malformed payload starts a fresh, bounded chain rather than an endless one.
 */
export function nextRetentionFollowUp(raw: unknown, maxFollowUps: number): number | null {
  const position = typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0;
  if (position >= maxFollowUps) return null;
  return position + 1;
}

/** Test-only: the capture throttle is module state and must not leak across tests. */
export function __resetBacklogCaptureThrottle(): void {
  lastBacklogCapture.clear();
}
