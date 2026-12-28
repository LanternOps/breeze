/**
 * Pool-health watchdog for the postgres.js connection-poisoning failure (#3214).
 *
 * THE FAILURE IT WATCHES FOR. Unpatched postgres.js 3.4.9 leaves a pooled
 * connection permanently unable to flush a deferred write once its socket dies
 * with one buffered. A poisoned slot then reconnects forever, timing out at
 * `connect_timeout` every time. Slots are lost one at a time (in the production
 * incident: 35 configured, 9 live after a few hours) and only an API restart
 * recovers them.
 *
 * THAT DEFECT IS NOW REPAIRED by `patches/postgres@3.4.9.patch` (#3225), and
 * `db/postgresJsPoolPoisoning.test.ts` asserts the repair holds. This watchdog
 * predates the patch and stays as defense-in-depth: it detects pool
 * degradation from ANY cause — including the patch silently ceasing to apply
 * (e.g. a postgres version bump that drops `patchedDependencies`), which is
 * exactly the failure the test's message warns about. If its `pool-degraded`
 * verdict ever fires again, check the patch is still applying before assuming
 * a new driver bug. This module cannot repair the pool; what it does is
 * collapse the diagnosis — which took hours of manual work during the
 * 2026-08-07 incident — into a single automatic verdict.
 *
 * THE DIAGNOSTIC TRICK. A sustained CONNECT_TIMEOUT rate on its own is
 * ambiguous: it looks identical whether the database is unreachable or the pool
 * is poisoned. The two are told apart by opening a BRAND NEW, single-use
 * connection to the same database, outside the main pool. A fresh postgres.js
 * client gets fresh connection closures, so it is immune to the poisoning:
 *
 *   - fresh connection succeeds  -> the DB is fine and the POOL is the problem
 *   - fresh connection also fails -> a real database/network fault
 *
 * That is exactly the manual step ("`psql` from the same host connected in under
 * a second") that ended the incident's guessing, performed automatically.
 *
 * WHAT THIS MODULE NEVER CLAIMS. There is no `healthy` verdict, on purpose. The
 * only evidence it has is a connect-timeout count that `dbConnectTimeoutStats`
 * documents as a FLOOR, and it does not observe pool slot occupancy at all — so
 * a pool that has quietly lost most of its slots while producing few
 * request-visible timeouts is below threshold, not proven well. The quiet verdict
 * is therefore named `below-threshold`, and every message states the measurement
 * rather than only the conclusion. Publishing an affirmative all-clear from
 * evidence that cannot support one is the failure mode this whole area of the
 * codebase exists to avoid.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not recycle or replace the `sql`
 * instance. `db/index.ts` hands the client to Drizzle at module load, and the
 * resulting `baseDb` is captured by the exported proxy, by every open
 * `withDbAccessContext` transaction, and by the AsyncLocalStorage stores.
 * Swapping it mid-flight would abort in-flight tenant transactions, and a bug in
 * that swap is a whole-API outage. Recycling is tracked separately; this module
 * is warn-only by design.
 */

import postgres from 'postgres';
import { captureMessage } from '../services/sentry';
import {
  DEFAULT_CONNECT_TIMEOUT_WINDOW_MS,
  getDbConnectTimeoutStats,
  type DbConnectTimeoutWindowStats,
} from '../services/dbConnectTimeoutStats';
import { resolveRequestDatabaseConfig } from './requestDatabaseConfig';
import {
  __resetConnectionBudgetForTests,
  maybeRefreshConnectionBudget,
  type SideClientRunner,
} from './connectionBudget';
import {
  WEDGED_BACKEND_PROLOGUE_QUERY_PREFIX,
  WEDGED_BACKEND_SCANNER_RECLAIM_MIN_AGE_MS,
  getWedgedBackendMinAgeMs,
  getWedgedBackendScanIntervalMs,
  isWedgedBackendReclaimDisabled,
  isWedgedBackendScanDisabled,
  isWedgedBackendScannerReclaimDisabled,
  requestWedgedBackendReclaim,
  scanWedgedBackends,
  type RequestWedgedBackendReclaimDeps,
  type WedgedBackendReclaimOutcome,
  type WedgedBackendScanner,
} from './wedgedBackends';

export type DbPoolHealthVerdict =
  /**
   * Connect-timeout rate is below the alert threshold, so no probe was run.
   * NOT a clean bill of health — see the module docblock.
   */
  | 'below-threshold'
  /** Timeouts are sustained, but a fresh connection succeeds — the #3214 signature. */
  | 'pool-degraded'
  /** Timeouts are sustained and a fresh connection fails too — a real DB fault. */
  | 'database-unreachable'
  /** The probe could not be carried out or its result proves nothing. */
  | 'unknown';

export const DB_POOL_HEALTH_VERDICTS: readonly DbPoolHealthVerdict[] = [
  'below-threshold',
  'pool-degraded',
  'database-unreachable',
  'unknown',
];

export interface DbPoolHealthAssessment {
  verdict: DbPoolHealthVerdict;
  stats: DbConnectTimeoutWindowStats;
  /** The `timeouts`-in-window count at or above which the probe runs. */
  thresholdTimeouts: number;
  /** Wall time the fresh-connection probe took, or null when it did not run. */
  probeMs: number | null;
  /** Probe failure message, or null when the probe succeeded or did not run. */
  probeError: string | null;
  /** Operator-facing one-liner. Always states the measurement, not just the verdict. */
  message: string;
  /**
   * Short, STABLE headline used as the Sentry event title. Deliberately free of
   * counts and durations, because Sentry groups by message text and an
   * interpolated rate would mint a fresh issue on every capture — an alert bound
   * to an issue that never repeats never fires twice.
   *
   * Be aware of what actually ships: `services/sentry.ts`'s `scrubEvent` deletes
   * `message`, `logentry` and `extra` from every outgoing event, so today the
   * only part of a capture that reaches Sentry is its ALLOWLISTED TAGS — which
   * is why `db_pool_health_verdict` had to be added to `ALLOWED_TAG_NAMES`. The
   * full numbers live on `console.warn` and in Prometheus. This field is kept
   * stable anyway so the grouping is correct if that scrubbing ever relaxes.
   */
  headline: string;
  at: number;
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function envFlag(name: string): boolean {
  return TRUTHY.has((process.env[name] ?? '').trim().toLowerCase());
}

function envInt(name: string, fallback: number, min: number): number {
  const raw = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return raw;
}

export function isDbPoolHealthMonitorDisabled(): boolean {
  return envFlag('DB_POOL_HEALTH_DISABLED');
}

/** How often the watchdog evaluates. Floor of 5s so it cannot be tuned into a hot loop. */
export function getDbPoolHealthIntervalMs(): number {
  return envInt('DB_POOL_HEALTH_INTERVAL_MS', 60_000, 5_000);
}

/** Trailing window the connect-timeout count is taken over. */
export function getDbPoolHealthWindowMs(): number {
  return envInt('DB_POOL_HEALTH_WINDOW_MS', DEFAULT_CONNECT_TIMEOUT_WINDOW_MS, 30_000);
}

/**
 * Timeouts within the window that trigger the probe.
 *
 * Default 10 over 5 minutes (2/min). Set well above the handful of timeouts a
 * healthy instance can produce during a failover or a deploy, and far below the
 * ~144/min the incident sustained, so an alert on this means something.
 */
export function getDbPoolHealthMinTimeouts(): number {
  return envInt('DB_POOL_HEALTH_MIN_TIMEOUTS', 10, 1);
}

/**
 * Hard bound on the probe, CLAMPED to half the watchdog interval.
 *
 * The clamp is not decoration. `DB_POOL_HEALTH_PROBE_TIMEOUT_MS` has a floor and
 * no natural ceiling while the interval floors at 5s, so the two knobs can
 * legally be set such that every probe outlives its tick. Combined with the
 * in-flight guard in `startDbPoolHealthMonitor`, this keeps the watchdog from
 * opening a growing number of fresh connections to a database that — in the
 * `pool-degraded` case it is diagnosing — is already the scarce resource.
 */
export function getDbPoolHealthProbeTimeoutMs(
  intervalMs: number = getDbPoolHealthIntervalMs(),
): number {
  return Math.min(
    envInt('DB_POOL_HEALTH_PROBE_TIMEOUT_MS', 5_000, 1_000),
    Math.floor(intervalMs / 2),
  );
}

/**
 * A degraded pool is a persistent CONDITION, not N distinct errors — it stays
 * broken until someone restarts the process, so every tick would report it. This
 * repo has twice had an unthrottled recurring warning exhaust the Sentry event
 * quota and black out ALL error reporting org-wide, so the capture is throttled.
 * Console logging stays unthrottled.
 */
export function getDbPoolHealthCaptureThrottleMs(): number {
  return envInt('DB_POOL_HEALTH_CAPTURE_THROTTLE_MS', 15 * 60_000, 0);
}

/** A probe returns void on success and throws on failure. */
export type DbPoolHealthProbe = () => Promise<void>;

/**
 * Thrown when the probe could not even be ATTEMPTED — an unparseable connection
 * URL, a driver that refused to construct. Distinct from a probe that ran and
 * failed, because the two license different conclusions: a failed attempt is
 * evidence the database is unreachable, whereas an attempt that never happened
 * is evidence of nothing at all.
 *
 * Reporting the latter as `database-unreachable` would be a confident, wrong
 * verdict issued with more authority than the raw error it replaced — the exact
 * misdirection `services/postgresConnectTimeout.ts` exists to remove, restated
 * one layer up.
 */
export class DbPoolProbeUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DbPoolProbeUnavailableError';
  }
}

/**
 * Thrown when the probe's own wall-clock budget expired.
 *
 * Separate from a driver-reported failure because this budget is a plain
 * `setTimeout`, and a `setTimeout` expires just as readily when the main thread
 * is too busy to run the socket callbacks as when the connection genuinely
 * failed — the precise ambiguity `services/postgresConnectTimeout.ts` was
 * written to resolve for `connect_timeout` (#3022). Treating it as proof the
 * database is unreachable would reintroduce that bug one layer up: a pegged
 * event loop would be reported as a database fault, with an explicit
 * "restarting the API will not help" attached to it.
 */
export class DbPoolProbeTimedOutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbPoolProbeTimedOutError';
  }
}

/**
 * Opens a single-use postgres.js client (max 1), runs `fn` on it, and closes it.
 *
 * MUST NOT reuse the main pool — that is the entire diagnostic. A fresh client
 * builds fresh connection closures, so it is unaffected by a poisoned slot in
 * the main pool and can therefore prove the database is reachable while the pool
 * cannot reach it. The same property makes it the right place for other reads
 * that must not queue behind (or spend a slot of) the request pool, such as the
 * connection-budget read (#14247).
 */
export async function withPoolHealthSideClient<T>(
  fn: (sql: postgres.Sql) => Promise<T>,
  timeoutMs: number = getDbPoolHealthProbeTimeoutMs(),
): Promise<T> {
  let client: ReturnType<typeof postgres>;
  try {
    const { url } = resolveRequestDatabaseConfig();
    client = postgres(url, {
      max: 1,
      // postgres.js takes seconds. Ceil so a sub-second budget still permits one
      // real attempt rather than being floored to an instant timeout.
      connect_timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
      idle_timeout: 1,
      max_lifetime: 30,
      // The probe is the one connection that must never be mistaken for request
      // traffic in pg_stat_activity while someone is debugging this exact failure.
      connection: { application_name: 'breeze-pool-health-probe' },
    });
  } catch (err) {
    // Config resolution or client construction failed, so no connection was ever
    // attempted. Say exactly that instead of blaming the database.
    throw new DbPoolProbeUnavailableError(
      `could not construct a probe client: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  try {
    // postgres.js has no pool-acquire timeout, so bound the whole attempt
    // ourselves — otherwise a probe against a saturated server could outlive the
    // watchdog interval and overlap the next tick.
    let timer: NodeJS.Timeout | undefined;
    return await Promise.race([
      fn(client),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DbPoolProbeTimedOutError(`pool-health probe exceeded ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  } finally {
    // Swallowed deliberately: this is cleanup on a diagnostic path, and a failed
    // close must not displace the probe's verdict. It is NOT free, though — a
    // failed close leaks the probe socket, and `pool-degraded` persists until
    // someone restarts, so this would run every tick until then and add one
    // leaked connection per tick to a database that is already under connection
    // pressure. Counted and logged rather than hidden.
    //
    // Routed through `Promise.resolve().then(...)` so a SYNCHRONOUS throw from
    // `end()` also lands in the catch instead of escaping this `finally` and
    // replacing the probe's real outcome.
    // `timeout: 0` destroys immediately instead of waiting to drain, so a probe
    // that already timed out cannot block on the connection it was diagnosing.
    await Promise.resolve()
      .then(() => client.end({ timeout: 0 }))
      .catch((endErr: unknown) => {
        probeCloseFailures += 1;
        console.warn(
          `[db-pool-health] probe client end() failed (${probeCloseFailures} total); the probe `
          + 'connection may be leaked against a database already under connection pressure:',
          endErr,
        );
      });
  }
}

/** Opens a single-use client and runs `select 1` on it. See `withPoolHealthSideClient`. */
export async function probeFreshDatabaseConnection(
  timeoutMs: number = getDbPoolHealthProbeTimeoutMs(),
): Promise<void> {
  await withPoolHealthSideClient((sql) => sql`select 1`.then(() => undefined), timeoutMs);
}

let probeCloseFailures = 0;

/** Probe connections whose close failed — each one is a possible leaked socket. */
export function getDbPoolHealthProbeCloseFailures(): number {
  return probeCloseFailures;
}

export interface AssessDbPoolHealthDeps {
  readStats?: (windowMs: number, now: number) => DbConnectTimeoutWindowStats;
  probe?: DbPoolHealthProbe;
  windowMs?: number;
  thresholdTimeouts?: number;
  now?: number;
}

/**
 * One evaluation. Every dependency is injectable so the verdict logic is unit
 * tested without a database or a timer.
 */
export async function assessDbPoolHealth(
  deps: AssessDbPoolHealthDeps = {},
): Promise<DbPoolHealthAssessment> {
  const now = deps.now ?? Date.now();
  const windowMs = deps.windowMs ?? getDbPoolHealthWindowMs();
  const thresholdTimeouts = deps.thresholdTimeouts ?? getDbPoolHealthMinTimeouts();
  const readStats = deps.readStats ?? getDbConnectTimeoutStats;
  const probe = deps.probe ?? probeFreshDatabaseConnection;

  const stats = readStats(windowMs, now);
  const rate =
    `${stats.timeouts} CONNECT_TIMEOUT(s) in ${windowMs}ms (${stats.ratePerMin.toFixed(1)}/min)`;
  const causes =
    `starvation=${stats.byCause['event-loop-starvation']} `
    + `connectivity=${stats.byCause.connectivity} unknown=${stats.byCause.unknown}`;

  if (stats.timeouts < thresholdTimeouts) {
    return {
      verdict: 'below-threshold',
      stats,
      thresholdTimeouts,
      probeMs: null,
      probeError: null,
      headline: '[db-pool-health] below threshold',
      message:
        `[db-pool-health] ${rate}, below the ${thresholdTimeouts} threshold — no probe run. `
        + `This is NOT a clean bill of health: the count is a floor (only timeouts that reach `
        + `app.onError or captureException are recorded) and pool slot occupancy is not `
        + `observed at all. Causes: ${causes}.`,
      at: now,
    };
  }

  const startedAt = Date.now();
  let probeError: string | null = null;
  let probeUnavailable = false;
  let probeTimedOut = false;
  try {
    await probe();
  } catch (err) {
    probeError = err instanceof Error ? err.message : String(err);
    probeUnavailable = err instanceof DbPoolProbeUnavailableError;
    probeTimedOut = err instanceof DbPoolProbeTimedOutError;
  }
  const probeMs = Date.now() - startedAt;

  if (probeUnavailable) {
    return {
      verdict: 'unknown',
      stats,
      thresholdTimeouts,
      probeMs,
      probeError,
      headline: '[db-pool-health] probe unavailable',
      message:
        `[db-pool-health] UNKNOWN — ${rate}, but the fresh-connection probe could not be `
        + `attempted (${probeError}), so nothing may be concluded about the pool OR the `
        + `database. Fix the probe's configuration before reading this signal. Causes: ${causes}.`,
      at: now,
    };
  }

  // A probe that merely TIMED OUT proves very little on its own: its budget is a
  // plain in-process timer, so it expires when the main thread is pegged for the
  // same reason the connect timeouts did (#3022). Calling that
  // `database-unreachable` would send an operator hunting a DB incident and
  // explicitly tell them a restart will not help, while the real fault is a
  // blocked loop.
  //
  // The test is deliberately framed as "is there positive evidence FOR a
  // connectivity fault", not "is there positive evidence against one". Framing
  // it the other way leaves the hole this branch exists to close: when the
  // event-loop monitor is disabled, still warming up, or sampling coarser than
  // the connect window, `diagnoseConnectTimeout` returns `unknown` for EVERY
  // timeout — so a starvation-dominance test would see a starvation count of 0,
  // find no dominance, and emit the confident wrong verdict in precisely the
  // configuration where the module has the least evidence.
  const connectivityDominates = stats.byCause.connectivity * 2 > stats.timeouts;
  if (probeTimedOut && !connectivityDominates) {
    return {
      verdict: 'unknown',
      stats,
      thresholdTimeouts,
      probeMs,
      probeError,
      headline: '[db-pool-health] probe timed out inconclusively',
      message:
        `[db-pool-health] UNKNOWN — ${rate}, and the probe timed out after ${probeMs}ms, but the `
        + `timeouts are not predominantly attributed to connectivity (${causes}). The probe's `
        + `budget is an in-process timer that needs the same event loop, so under starvation — `
        + `or with no event-loop measurement at all — its expiry is NOT evidence about the `
        + `database (#3022). Rule out main-thread starvation before treating this as a DB fault.`,
      at: now,
    };
  }

  if (probeError === null) {
    return {
      verdict: 'pool-degraded',
      stats,
      thresholdTimeouts,
      probeMs,
      probeError: null,
      headline: '[db-pool-health] POOL DEGRADED (#3214)',
      message:
        `[db-pool-health] POOL DEGRADED — ${rate}, yet a brand-new connection to the same `
        + `database succeeded in ${probeMs}ms. The database is reachable; the request pool is `
        + `not. This is the postgres.js connection-poisoning signature (#3214): a pooled `
        + `connection whose socket died with a buffered write can never flush again, so it `
        + `reconnect-loops on CONNECT_TIMEOUT forever and its slot is lost for the life of the `
        + `process. The pool cannot self-heal — restart the API process to recover it. `
        + `Causes: ${causes}.`,
      at: now,
    };
  }

  return {
    verdict: 'database-unreachable',
    stats,
    thresholdTimeouts,
    probeMs,
    probeError,
    headline: '[db-pool-health] DATABASE UNREACHABLE',
    message:
      `[db-pool-health] DATABASE UNREACHABLE — ${rate}, and a brand-new connection to the same `
      + `database ALSO failed after ${probeMs}ms (${probeError}). This is NOT the #3214 pool `
      + `poisoning: the fault is in the database, the network, TLS, or auth. Restarting the API `
      + `will not help. Causes: ${causes}.`,
    at: now,
  };
}

let timer: NodeJS.Timeout | null = null;
let activeIntervalMs: number | null = null;
let checkInFlight = false;

type ConnectionBudgetRefresher = (run: SideClientRunner) => Promise<void>;
let connectionBudgetRefresher: ConnectionBudgetRefresher = (run) => maybeRefreshConnectionBudget(run);

/** Test seam: lets lifecycle tests run the timer without opening a real socket. */
export function __setConnectionBudgetRefresherForTests(fn: ConnectionBudgetRefresher): void {
  connectionBudgetRefresher = fn;
}

/** Never rejects: the budget read is best-effort and must not wedge `checkInFlight`. */
function refreshBudgetOnSideClient(): Promise<void> {
  // The real refresher never rejects (it counts and logs its own failures);
  // this only keeps a broken one from wedging the guard, and says so.
  const logged = (err: unknown) => {
    console.warn('[db-connection-budget] the budget refresher failed:', err);
  };
  try {
    return connectionBudgetRefresher(withPoolHealthSideClient).catch(logged);
  } catch (err) {
    logged(err);
    return Promise.resolve();
  }
}
let lastAssessment: DbPoolHealthAssessment | null = null;
let checkFailures = 0;
let lastCaptureAtByKey = new Map<string, number>();
let suppressedSinceCaptureByKey = new Map<string, number>();

/**
 * Latest verdict, or null when the watchdog has not evaluated yet, is disabled,
 * or its last evaluation FAILED. Consumers must publish a null as "not
 * observed" — never as a healthy pool.
 */
export function getLastDbPoolHealthAssessment(): DbPoolHealthAssessment | null {
  return lastAssessment;
}

/** Evaluations that threw before producing a verdict. Monotonic. */
export function getDbPoolHealthCheckFailures(): number {
  return checkFailures;
}

/**
 * Throttle gate. Returns true — and RECORDS the claim — at most once per
 * `throttleMs` per key.
 *
 * Named `claim…` rather than `should…` because it mutates: a caller who
 * evaluates it twice (the natural "if I'm going to capture, also do X" refactor)
 * would silently lose every subsequent alert, and no test would catch it. The
 * name is the guard.
 */
export function claimDbPoolHealthCaptureSlot(
  key: string,
  now: number,
  throttleMs: number,
): boolean {
  if (throttleMs === 0) return true;
  const lastAt = lastCaptureAtByKey.get(key);
  if (lastAt === undefined || now - lastAt >= throttleMs) {
    lastCaptureAtByKey.set(key, now);
    return true;
  }
  suppressedSinceCaptureByKey.set(key, (suppressedSinceCaptureByKey.get(key) ?? 0) + 1);
  return false;
}

function takeSuppressedCount(key: string): number {
  const n = suppressedSinceCaptureByKey.get(key) ?? 0;
  suppressedSinceCaptureByKey.delete(key);
  return n;
}

/**
 * Run one evaluation and report it. Never throws — it is a watchdog, and a
 * watchdog that can crash the tick it runs on is worse than none.
 */
export async function runDbPoolHealthCheck(
  deps: AssessDbPoolHealthDeps = {},
): Promise<DbPoolHealthAssessment | null> {
  try {
    const assessment = await assessDbPoolHealth(deps);
    lastAssessment = assessment;

    if (assessment.verdict === 'below-threshold') return assessment;

    console.warn(assessment.message);
    const throttleMs = getDbPoolHealthCaptureThrottleMs();
    if (claimDbPoolHealthCaptureSlot(assessment.verdict, assessment.at, throttleMs)) {
      // NB: takeSuppressedCount also RESETS the counter, so this call must
      // happen exactly once per capture whether or not anyone reads the value.
      const suppressed = takeSuppressedCount(assessment.verdict);
      // On the console, not in a Sentry field: this used to ride along in
      // `extra`, which was never attached to the event and was deleted by
      // scrubEvent regardless (BREEZE-18). A raw count is also the wrong shape
      // for a tag — unbounded cardinality. The operator-facing point is that a
      // storm must not look like a single occurrence, and the console is where
      // that lands truthfully.
      if (suppressed > 0) {
        console.warn(
          `[db-pool-health] ${suppressed} capture(s) suppressed by the throttle since the last report `
          + `(verdict=${assessment.verdict}).`,
        );
      }
      // Wrapped: a valid assessment has already been stored, and the outer catch
      // now CLEARS `lastAssessment`. Letting a reporter fault fall through to it
      // would erase a real `pool-degraded` verdict from /metrics at the exact
      // moment it fired, and show the operator a reporting error instead.
      try {
        // `db_pool_health_verdict` is the only field that survives — scrubEvent
        // deletes message/logentry from every event — so it carries the
        // actionable part, alongside the required `event_code`. The full prose
        // and the suppression count are on console.warn above.
        captureMessage(assessment.headline, {
          eventCode: 'db_pool_health_degraded',
          tags: { db_pool_health_verdict: assessment.verdict },
        });
      } catch (captureErr) {
        console.error('[db-pool-health] failed to report verdict to Sentry:', captureErr);
      }
    }
    return assessment;
  } catch (err) {
    checkFailures += 1;
    // Do NOT leave the previous verdict standing. `lastAssessment` drives the
    // Prometheus verdict series, so keeping a stale value here would republish
    // an old below-threshold reading on every scrape, for hours, about a
    // watchdog that has been dead the whole time — an affirmative wrong answer,
    // which is worse than the "not observed" that null produces.
    lastAssessment = null;
    console.error('[db-pool-health] check failed:', err);
    // Reaching Sentry matters as much here as for the verdicts themselves: a
    // watchdog failing on every tick is otherwise console-only, which is exactly
    // the invisibility this module exists to remove. Throttled on its own key so
    // it cannot flood, and wrapped because the reporter may be what failed.
    if (
      claimDbPoolHealthCaptureSlot(
        'check-failed',
        Date.now(),
        getDbPoolHealthCaptureThrottleMs(),
      )
    ) {
      try {
        captureMessage('[db-pool-health] watchdog evaluation failed', {
          eventCode: 'db_pool_health_check_failed',
          tags: { db_pool_health_verdict: 'check-failed' },
        });
      } catch {
        // The reporter is the thing that failed; the console line above stands.
      }
    }
    return null;
  }
}

/**
 * Start the watchdog. Idempotent. Returns the effective interval, or null when
 * disabled — mirroring `startEventLoopMonitor`, so the caller can log which
 * happened instead of the instance going silently blind.
 */
export function startDbPoolHealthMonitor(): number | null {
  if (isDbPoolHealthMonitorDisabled()) return null;
  // Return the interval the ARMED timer actually uses, not a fresh read of the
  // env — otherwise a second call after an env change reports a cadence the
  // watchdog is not running at, and the boot log would state it as fact.
  if (timer) return activeIntervalMs;

  activeIntervalMs = getDbPoolHealthIntervalMs();
  timer = setInterval(() => {
    // A probe can outlive its tick (a saturated server, a blocked loop). Without
    // this guard those ticks stack, and each one opens another fresh connection
    // to a database that in the `pool-degraded` case is already the scarce
    // resource — the watchdog would then worsen the condition it is diagnosing.
    // Never silent: a skipped tick is itself a signal.
    if (checkInFlight) {
      console.warn(
        '[db-pool-health] skipping tick — the previous check (or connection-budget read) is still in flight, '
        + 'so the probe or the read outlived its interval.',
      );
      return;
    }
    checkInFlight = true;
    // The budget refresh (#14247) runs AFTER the check settles and inside this
    // guard, so at most one side connection from this module is open at a time.
    void runDbPoolHealthCheck()
      .then(() => refreshBudgetOnSideClient())
      .finally(() => {
        checkInFlight = false;
      });
  }, activeIntervalMs);
  // Unref'd: the watchdog must never be the reason the process stays alive.
  timer.unref?.();
  // Boot read (#14247): do not wait a whole interval for the first ratio.
  checkInFlight = true;
  void refreshBudgetOnSideClient().finally(() => {
    checkInFlight = false;
  });
  return activeIntervalMs;
}

export function stopDbPoolHealthMonitor(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
    activeIntervalMs = null;
  }
}

export function __resetDbPoolHealthMonitorForTests(): void {
  stopDbPoolHealthMonitor();
  __resetWedgedBackendMonitorForTests();
  checkInFlight = false;
  connectionBudgetRefresher = (run) => maybeRefreshConnectionBudget(run);
  __resetConnectionBudgetForTests();
  lastAssessment = null;
  checkFailures = 0;
  probeCloseFailures = 0;
  lastCaptureAtByKey = new Map();
  suppressedSinceCaptureByKey = new Map();
}

// ---------------------------------------------------------------------------
// #6048 — wedged-backend detector
// ---------------------------------------------------------------------------
//
// A SECOND, INDEPENDENT signal, deliberately not folded into the verdict above.
// The #3214 watchdog only probes once the CONNECT_TIMEOUT rate crosses a
// threshold, and the #6048 incident produced zero connect timeouts: one slot
// quietly disappeared and the pool absorbed it for three days. Gating this scan
// on that rate would therefore have missed the very failure it exists to catch.
//
// It also cannot be answered from inside the process. The client has no way to
// tell "this connection is wedged" from "this connection is busy" — the
// evidence lives in `pg_stat_activity`, on the server. So the scan runs on its
// own slower cadence over its own fresh side connection (see db/wedgedBackends.ts).
//
// Reclaim (#6348). This detector originally only reported, leaving termination
// to the prologue deadline. Four occurrences in prod proved that insufficient:
// the wedged connection was one NO caller was awaiting (its prologue deadline
// was armed before pool wait/connect, and the reclaim it requested required an
// `xact_start` older than 15 s that a freshly connected backend never had), so
// the detector logged the wedge every 5 minutes and nothing ever cleared it.
//
// So when the wide scan sees a backend in the prologue shape, the scanner now
// requests a pass through the SAME `requestWedgedBackendReclaim` path the
// deadline uses — never a direct `pg_terminate_backend` from this threshold.
// That keeps every existing safety bound: the narrow server-side predicate
// (same role + db, client backend, active/ClientRead, breeze prologue
// `set_config` only), the two-snapshot "has not moved" confirmation, the
// per-pass cap, single-flight, and the interval floor. When the scanner starts
// its own pass, the age clock is floored at 5 minutes regardless of the
// detector's own threshold. If a prologue-deadline pass is already in flight,
// the scanner joins it instead (single-flight), and that pass keeps its own
// shorter deadline-derived floor. That is no weaker than before this change,
// because the deadline path already ran that pass independently. Kill-switch: DB_WEDGED_BACKEND_SCANNER_RECLAIM_DISABLED (and the
// global DB_WEDGED_BACKEND_RECLAIM_DISABLED).

/**
 * What the scanner did about reclaim on this pass.
 *  - `not-needed`: no wedged row had the prologue shape (or the scan failed).
 *  - `disabled`: a kill-switch is set.
 *  - `declined`: the reclaimer's interval floor refused the request.
 *  - `ran`: a pass ran (or an in-flight one was joined); see `reclaim`.
 */
export type WedgedBackendScannerReclaimStatus = 'not-needed' | 'disabled' | 'declined' | 'ran';

export interface WedgedBackendObservation {
  /** Backends matching the pathological predicate, or null when the scan failed. */
  count: number | null;
  /** Pids observed, for the log line. Never a metric label — unbounded cardinality. */
  pids: number[];
  /** Age of the oldest match, in seconds. */
  oldestAgeSeconds: number | null;
  /** Threshold the scan used. */
  minAgeMs: number;
  /** Scan failure message, or null. */
  error: string | null;
  at: number;
  /** Scanner-driven reclaim decision for this pass (#6348). */
  reclaimStatus: WedgedBackendScannerReclaimStatus;
  /** Outcome of the reclaim pass when `reclaimStatus === 'ran'`, else null. */
  reclaim: WedgedBackendReclaimOutcome | null;
}

let lastWedgedObservation: WedgedBackendObservation | null = null;
let lastWedgedScanSuccessAt = 0;
let wedgedScanFailures = 0;
let wedgedScanTimer: NodeJS.Timeout | null = null;
let wedgedScanInFlight = false;

/**
 * Latest observation, or null when the detector has not run yet or is disabled.
 * A FAILED scan stores an observation whose `count` is null — consumers must
 * publish that as "not observed", never as "no wedged backends", which is the
 * same rule the verdict above follows and for the same reason.
 */
export function getLastWedgedBackendObservation(): WedgedBackendObservation | null {
  return lastWedgedObservation;
}

/**
 * Epoch ms of the last SUCCESSFUL scan, or 0. Publish it: a stale zero-count
 * reading and a detector that has been dead for an hour look identical without it.
 */
export function getLastWedgedBackendScanSuccessAt(): number {
  return lastWedgedScanSuccessAt;
}

/** Scans that failed before producing a count. Monotonic. */
export function getWedgedBackendScanFailures(): number {
  return wedgedScanFailures;
}

export interface RunWedgedBackendScanDeps {
  scan?: WedgedBackendScanner;
  minAgeMs?: number;
  now?: number;
  throttleMs?: number;
  /**
   * Overrides for the scanner-driven reclaim pass (tests). The reclaim's
   * snapshots default to `scan` above; `minAgeMs` is not overridable here — it
   * is always at least {@link WEDGED_BACKEND_SCANNER_RECLAIM_MIN_AGE_MS}.
   */
  reclaim?: Omit<RequestWedgedBackendReclaimDeps, 'minAgeMs'>;
}

/**
 * Scanner-driven reclaim (#6348). Never throws: `requestWedgedBackendReclaim`
 * and the pass it runs are both non-throwing, and the outcome is reported, not
 * raised.
 */
async function reclaimFromScan(
  rows: readonly { query: string }[],
  detectorMinAgeMs: number,
  deps: RunWedgedBackendScanDeps,
): Promise<{ status: WedgedBackendScannerReclaimStatus; outcome: WedgedBackendReclaimOutcome | null }> {
  // Only spend a side connection when something wedged actually looks like the
  // prologue. The server-side predicate re-checks this; this is just the gate.
  if (
    !rows.some(
      (row) => typeof row.query === 'string' && row.query.startsWith(WEDGED_BACKEND_PROLOGUE_QUERY_PREFIX),
    )
  ) {
    return { status: 'not-needed', outcome: null };
  }
  if (isWedgedBackendScannerReclaimDisabled() || isWedgedBackendReclaimDisabled()) {
    return { status: 'disabled', outcome: null };
  }

  const pass = requestWedgedBackendReclaim({
    scan: deps.scan,
    ...deps.reclaim,
    minAgeMs: Math.max(detectorMinAgeMs, WEDGED_BACKEND_SCANNER_RECLAIM_MIN_AGE_MS),
  });
  if (pass === null) {
    console.warn(
      '[db-wedged-backend] scanner reclaim declined (inside the retry floor); '
        + 'the next scan will request again.',
    );
    return { status: 'declined', outcome: null };
  }

  const outcome = await pass;
  if (outcome.error !== null) {
    console.warn('[db-wedged-backend] scanner reclaim pass failed:', outcome.error);
    if (
      claimDbPoolHealthCaptureSlot(
        'wedged-backend-reclaim-failed',
        deps.now ?? Date.now(),
        deps.throttleMs ?? getDbPoolHealthCaptureThrottleMs(),
      )
    ) {
      try {
        captureMessage('[db-wedged-backend] reclamation pass failed (#6048)', {
          eventCode: 'db_wedged_backend_reclaim_failed',
          tags: { db_pool_health_verdict: 'wedged-backend-reclaim-failed' },
        });
      } catch (captureErr) {
        console.error('[db-wedged-backend] failed to report reclaim failure to Sentry:', captureErr);
      }
    }
  } else {
    console.warn(
      `[db-wedged-backend] scanner reclamation pass (#6348): scanned=${outcome.scanned} `
        + `confirmed=${outcome.confirmed} terminated=[${outcome.terminated.join(',')}] `
        + `cappedAt=${outcome.cappedAt ?? 'none'}`,
    );
  }
  return { status: 'ran', outcome };
}

/**
 * One detector pass. Never throws — same contract as the watchdog above.
 */
export async function runWedgedBackendScan(
  deps: RunWedgedBackendScanDeps = {},
): Promise<WedgedBackendObservation> {
  const now = deps.now ?? Date.now();
  const minAgeMs = deps.minAgeMs ?? getWedgedBackendMinAgeMs();
  const scan = deps.scan ?? scanWedgedBackends;

  try {
    // `prologueOnly: false` — the detector reports the WHOLE class. The
    // reclaimer's narrower `set_config` filter exists to bound what it may
    // signal; applying it here would hide a wedge of a different shape, which is
    // exactly as interesting and nobody would be looking for it.
    const rows = await scan(minAgeMs, false);
    const observation: WedgedBackendObservation = {
      count: rows.length,
      pids: rows.map((row) => row.pid),
      oldestAgeSeconds: rows.length > 0 ? Math.max(...rows.map((row) => row.ageSeconds)) : null,
      minAgeMs,
      error: null,
      at: now,
      reclaimStatus: 'not-needed',
      reclaim: null,
    };
    lastWedgedObservation = observation;
    lastWedgedScanSuccessAt = now;

    if (rows.length > 0) {
      const detail = rows
        .map(
          (row) =>
            `pid=${row.pid} age=${Math.round(row.ageSeconds)}s query=${JSON.stringify(row.query)}`,
        )
        .join('; ');
      console.warn(
        `[db-wedged-backend] ${rows.length} backend(s) have been active/ClientRead inside an open `
          + `transaction for more than ${Math.round(minAgeMs / 1000)}s. Each one pins a pool slot `
          + `that no server-side or driver timeout can reclaim (#6048). ${detail}`,
      );
      if (
        claimDbPoolHealthCaptureSlot(
          'wedged-backends',
          now,
          deps.throttleMs ?? getDbPoolHealthCaptureThrottleMs(),
        )
      ) {
        try {
          // Stable headline, count in the log only: Sentry groups by message
          // text, and an interpolated count would mint a new issue per scrape —
          // an alert bound to an issue that never repeats never fires twice.
          captureMessage('[db-wedged-backend] wedged ClientRead backends detected (#6048)', {
            eventCode: 'db_wedged_client_read_backends',
            tags: { db_pool_health_verdict: 'wedged-backends' },
          });
        } catch (captureErr) {
          console.error('[db-wedged-backend] failed to report to Sentry:', captureErr);
        }
      }

      const { status, outcome } = await reclaimFromScan(rows, minAgeMs, deps);
      observation.reclaimStatus = status;
      observation.reclaim = outcome;
    }
    return observation;
  } catch (err) {
    wedgedScanFailures += 1;
    const observation: WedgedBackendObservation = {
      count: null,
      pids: [],
      oldestAgeSeconds: null,
      minAgeMs,
      error: err instanceof Error ? err.message : String(err),
      at: now,
      reclaimStatus: 'not-needed',
      reclaim: null,
    };
    // Do NOT leave the previous observation standing: a stale count of 0
    // republished on every scrape is an affirmative wrong answer about a
    // detector that has been blind the whole time.
    lastWedgedObservation = observation;
    console.error('[db-wedged-backend] scan failed:', err);
    return observation;
  }
}

/** Start the detector. Idempotent. Returns the interval, or null when disabled. */
export function startWedgedBackendMonitor(): number | null {
  if (isDbPoolHealthMonitorDisabled() || isWedgedBackendScanDisabled()) return null;
  if (wedgedScanTimer) return activeWedgedScanIntervalMs;

  activeWedgedScanIntervalMs = getWedgedBackendScanIntervalMs();
  wedgedScanTimer = setInterval(() => {
    if (wedgedScanInFlight) {
      console.warn('[db-wedged-backend] skipping tick — the previous scan is still in flight.');
      return;
    }
    wedgedScanInFlight = true;
    void runWedgedBackendScan().finally(() => {
      wedgedScanInFlight = false;
    });
  }, activeWedgedScanIntervalMs);
  wedgedScanTimer.unref?.();
  return activeWedgedScanIntervalMs;
}

let activeWedgedScanIntervalMs: number | null = null;

export function stopWedgedBackendMonitor(): void {
  if (wedgedScanTimer) {
    clearInterval(wedgedScanTimer);
    wedgedScanTimer = null;
    activeWedgedScanIntervalMs = null;
  }
}

export function __resetWedgedBackendMonitorForTests(): void {
  stopWedgedBackendMonitor();
  wedgedScanInFlight = false;
  lastWedgedObservation = null;
  lastWedgedScanSuccessAt = 0;
  wedgedScanFailures = 0;
}
