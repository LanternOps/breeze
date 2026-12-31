/**
 * Runtime connection-budget ratio (#14247, #13656 W5p).
 *
 * The connection budget rule is `Σ(P + s) + overlap ≤ 0.8 × max_connections`:
 * every API and worker process holds a request pool of P connections plus s
 * side connections, and rolling deploys briefly overlap two generations. This
 * module measures the left-hand side at runtime instead of trusting the
 * arithmetic: `breeze_db_connection_budget_ratio` = (backends named
 * `breeze-api` in pg_stat_activity) / `max_connections`.
 *
 * The ratio is cluster-wide, so every process reports the same value (give or
 * take the refresh phase); the alert therefore aggregates with `max()`.
 *
 * The read runs on the pool-health probe's single-use SIDE client, injected as
 * `run` — never on the request pool. Measuring a saturated pool through that
 * same pool would queue behind the very pressure being measured, and would
 * spend one of the connections it counts. For that reason this module must NOT
 * import `./index`, `../db` or the postgres driver (type-only import allowed).
 *
 * A failed read leaves the metric ABSENT (never a stale or zero value that
 * would read as "healthy") and is logged once until a read succeeds again.
 */
import type postgres from 'postgres';
import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from '../services/metricsRegistry';

export type SideClientRunner = <T>(fn: (sql: postgres.Sql) => Promise<T>) => Promise<T>;

export const CONNECTION_BUDGET_RATIO_METRIC = 'breeze_db_connection_budget_ratio';
export const CONNECTION_BUDGET_READ_FAILURES_METRIC = 'breeze_db_connection_budget_read_failures_total';
export const CONNECTION_BUDGET_WARN_RATIO = 0.8;
export const CONNECTION_BUDGET_REFRESH_MS = 300_000;

const ratioGauge: Gauge =
  (metricsRegistry.getSingleMetric(CONNECTION_BUDGET_RATIO_METRIC) as Gauge | undefined)
  ?? new Gauge({
    name: CONNECTION_BUDGET_RATIO_METRIC,
    help: 'breeze-api backends in pg_stat_activity divided by max_connections (#13656 W5p); cluster-wide, absent when the read fails',
    registers: [metricsRegistry],
  });

const readFailures: Counter =
  (metricsRegistry.getSingleMetric(CONNECTION_BUDGET_READ_FAILURES_METRIC) as Counter | undefined)
  ?? new Counter({
    name: CONNECTION_BUDGET_READ_FAILURES_METRIC,
    help: 'Connection-budget reads (SHOW max_connections + pg_stat_activity count) that failed',
    registers: [metricsRegistry],
  });

/**
 * prom-client seeds an unlabelled gauge with 0 at construction and again on
 * `reset()`, so a bare `reset()` would export "0% used" (healthy) for a series
 * that was never read. `remove()` drops that seeded sample: the series is truly
 * absent.
 */
function clearRatio(): void {
  ratioGauge.reset();
  ratioGauge.remove();
}
clearRatio();

let failureLogged = false;
let overBudget = false;
let lastAttemptAt: number | null = null;
let inFlight: Promise<void> | null = null;

export interface ConnectionBudgetReading {
  maxConnections: number;
  backends: number;
  ratio: number | null;
}

export function computeConnectionBudgetRatio(backends: number, maxConnections: number): number | null {
  if (!Number.isFinite(maxConnections) || maxConnections <= 0) return null;
  if (!Number.isFinite(backends)) return null;
  return backends / maxConnections;
}

/** Both statements run in one side-client session. */
export async function readConnectionBudget(run: SideClientRunner): Promise<ConnectionBudgetReading> {
  return run(async (sql) => {
    const maxRows = await sql`SHOW max_connections`;
    const countRows = await sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = 'breeze-api'`;
    const maxConnections = Number((maxRows[0] as Record<string, unknown> | undefined)?.max_connections);
    const backends = Number((countRows[0] as Record<string, unknown> | undefined)?.count);
    if (!Number.isFinite(maxConnections) || !Number.isFinite(backends)) {
      throw new Error('connection budget read returned a non-numeric value');
    }
    return { maxConnections, backends, ratio: computeConnectionBudgetRatio(backends, maxConnections) };
  });
}

/** Never throws. */
export async function refreshConnectionBudget(run: SideClientRunner): Promise<void> {
  try {
    const { maxConnections, backends, ratio } = await readConnectionBudget(run);
    if (ratio === null) throw new Error(`unusable max_connections (${maxConnections})`);
    ratioGauge.set(ratio);
    failureLogged = false;
    if (ratio > CONNECTION_BUDGET_WARN_RATIO) {
      if (!overBudget) {
        console.warn(
          `[db-connection-budget] ${backends} breeze-api backends of max_connections=${maxConnections} `
          + `(${(ratio * 100).toFixed(1)}%) exceeds the ${CONNECTION_BUDGET_WARN_RATIO * 100}% budget; `
          + 'lower DB_POOL_MAX / process count or raise POSTGRES_MAX_CONNECTIONS.',
        );
      }
      overBudget = true;
    } else {
      overBudget = false;
    }
  } catch (err) {
    readFailures.inc();
    // No stale value may remain: absent means "not observed", not "healthy".
    clearRatio();
    overBudget = false;
    if (!failureLogged) {
      failureLogged = true;
      console.warn(
        '[db-connection-budget] could not read the connection budget; the metric is unset until a read succeeds:',
        err instanceof Error ? err.message : err,
      );
    }
  }
}

/** Refresh at most every CONNECTION_BUDGET_REFRESH_MS; single-flight; the first call always runs. */
export function maybeRefreshConnectionBudget(run: SideClientRunner, now: number = Date.now()): Promise<void> {
  if (inFlight) return inFlight;
  if (lastAttemptAt !== null && now - lastAttemptAt < CONNECTION_BUDGET_REFRESH_MS) {
    return Promise.resolve();
  }
  lastAttemptAt = now;
  inFlight = refreshConnectionBudget(run).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

export function __resetConnectionBudgetForTests(): void {
  failureLogged = false;
  overBudget = false;
  lastAttemptAt = null;
  inFlight = null;
  clearRatio();
  readFailures.reset();
}
