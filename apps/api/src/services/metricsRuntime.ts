/**
 * Role-agnostic RUNTIME metrics: process identity, event-loop lag (#3022) and
 * Postgres pool health (#3214).
 *
 * Extracted from `routes/metrics.ts` for #4143. Every series here describes the
 * PROCESS, not the HTTP surface, so all of it is equally meaningful in a
 * worker-role container — and, per the incidents that produced #3022 and
 * #3214, it matters MOST there: the pool-exhaustion and event-loop-starvation
 * signatures were loudest on the patch scheduler and the heavy jobs, which is
 * precisely the work that moved off the api process in split-role mode
 * (#4086). Left inside the route file, none of it could be published by the
 * container running that work.
 *
 * Import closure: `prom-client`, `./metricsRegistry`, `./eventLoopMonitor`,
 * `./dbConnectTimeoutStats`, `../db/dbPoolHealthMonitor`, `../db/poolAdmission`,
 * `../db/prologueDeadline`, `../db/lagTolerantTimeout` and `../db/readOnlyDatabase`
 * (`@breeze/shared` only) — none of which
 * reach `routes/`, which is what lets `worker.ts` load this module at boot
 * without violating `services/workerEntrypointClosure.contract.test.ts`.
 *
 * Importing this module REGISTERS the series (module-scope `new Gauge({
 * registers: [metricsRegistry] })`). Registration is therefore per-process and
 * happens exactly once — a second import is a no-op, and a process that never
 * imports it publishes none of these series rather than publishing zeros.
 */
import { Counter, Gauge } from 'prom-client';

import { metricsRegistry } from './metricsRegistry';
import { getEventLoopLagStats, readLatestEventLoopLag } from './eventLoopMonitor';
import { getDbConnectTimeoutStats, setDbConnectTimeoutMetricsRecorder } from './dbConnectTimeoutStats';
import {
  DB_POOL_HEALTH_VERDICTS,
  getDbPoolHealthCheckFailures,
  getDbPoolHealthProbeCloseFailures,
  getDbPoolHealthWindowMs,
  getLastDbPoolHealthAssessment,
  getLastWedgedBackendObservation,
  getLastWedgedBackendScanSuccessAt,
  getWedgedBackendScanFailures,
} from '../db/dbPoolHealthMonitor';
import {
  getWedgedBackendReclaimFailures,
  getWedgedBackendReclaimSkipCount,
  getWedgedBackendReclaimTerminatedTotal,
  getWedgedBackendSideClientCloseFailures,
} from '../db/wedgedBackends';
import { ABANDONED_RETURN_KINDS, getRequestPoolAdmission } from '../db/poolAdmission';
import { POOL_LANES } from '../db/poolLane';
import { getDeadlineExpiryTotals } from '../db/prologueDeadline';
import { getDbContextCounts } from '../db/dbContextCounts';
import { TIMER_LATENESS_VALUES } from '../db/lagTolerantTimeout';
import { getDiskFullErrorsLogged, isPoolObservedReadOnly } from '../db/readOnlyDatabase';
import { getProcessAutoPrepareAdmission } from '../db/autoPrepare';
// W07: process CPU + owned agent sockets (spec §3 agent-cost KPI)
import './capacityMetrics';

const register = metricsRegistry;

const processStartTimeGauge = new Gauge({
  name: 'process_start_time_seconds',
  help: 'Start time of the process since unix epoch in seconds',
  registers: [register]
});

const nodejsVersionInfoGauge = new Gauge({
  name: 'nodejs_version_info',
  help: 'Node.js version info',
  labelNames: ['version'] as const,
  registers: [register]
});

// #3022 — event-loop lag as a scrapable series. This is the metric whose
// absence made the original incident a manual investigation: three unrelated
// Sentry signatures, all downstream of a stalled main thread, and nothing in
// the dashboards that showed the stall itself.
//
// Seconds, per Prometheus base-unit convention. The `breeze_` prefix is
// deliberate — prom-client's `collectDefaultMetrics()` is not called anywhere in
// this API, so there is no upstream `nodejs_eventloop_lag_*` series to collide
// with or to inherit alert rules from. These are ours and are named as such.
//
// `_lag_max_seconds` is INSTANTANEOUS (last completed sampling interval plus any
// in-flight stall), matching upstream's reset-per-collection semantics. Feeding
// it from the retained high-water mark instead would keep a 1.2s blip elevated
// for the full retention window, so `starved == 1 for 1m` would fire on a
// momentary spike and `max_over_time` would count one stall many times. The
// high-water mark is still published, under a name that says so.
const eventLoopLagMaxGauge = new Gauge({
  name: 'breeze_nodejs_eventloop_lag_max_seconds',
  help: 'Event-loop delay over the last completed sampling interval, including any in-flight stall',
  registers: [register]
});

const eventLoopLagWindowMaxGauge = new Gauge({
  name: 'breeze_nodejs_eventloop_lag_window_max_seconds',
  help: 'Worst event-loop delay retained across the whole sampling window (high-water mark)',
  registers: [register]
});

// Named `_window_` to match its time base. It summarises the retained window,
// while `_lag_max_seconds` is instantaneous — leaving it as a bare `_lag_mean_`
// made the two read as a matched max/mean pair that they are not, and a
// recovered loop could publish a max BELOW its mean (0.005 vs 0.011), which on
// a dashboard reads as an instrumentation bug.
const eventLoopLagWindowMeanGauge = new Gauge({
  name: 'breeze_nodejs_eventloop_lag_window_mean_seconds',
  help: 'Mean event-loop delay across the retained sampling window',
  registers: [register]
});

// Derived from the INSTANTANEOUS lag so it clears as soon as the loop recovers.
// Exposed as its own series rather than left to a `> threshold` alert
// expression so the API's own starvation threshold — configurable via
// EVENT_LOOP_STARVATION_WARN_MS — stays the single definition of "starved",
// instead of being restated (and drifting) in the alerting rules.
const eventLoopStarvedGauge = new Gauge({
  name: 'breeze_nodejs_eventloop_starved',
  help: '1 when the current event-loop lag is at or above the configured starvation threshold, else 0',
  registers: [register]
});

// 0 whenever the monitor is disabled or not yet started. Without this, the
// gauges above sit at 0 in exactly that case and read as a perfectly healthy
// loop — alert on `monitored == 0` to catch a blind instance.
const eventLoopMonitoredGauge = new Gauge({
  name: 'breeze_nodejs_eventloop_monitored',
  help: '1 when event-loop lag instrumentation is running, else 0',
  registers: [register]
});

// #3214 — Postgres CONNECT_TIMEOUT as a first-class series. During the incident
// this signal existed only as individual Sentry events and console lines, so the
// thing that actually mattered — the RATE, sustained at ~144/min for hours while
// the pool decayed from 35 live connections to 9 — was invisible. `cause` comes
// from services/postgresConnectTimeout.ts, so a starved event loop (#3022) can
// be told apart from a genuine connect failure on the same chart.
const dbConnectTimeoutsTotal = new Counter({
  name: 'breeze_db_connect_timeouts_total',
  help: 'Total Postgres CONNECT_TIMEOUT errors observed, by diagnosed cause',
  labelNames: ['cause'] as const,
  registers: [register]
});

// The same rate the watchdog evaluates, republished so an alert rule and the
// warning in the logs derive from one number instead of two definitions that can
// drift apart.
const dbConnectTimeoutRateGauge = new Gauge({
  name: 'breeze_db_connect_timeout_rate_per_min',
  help: 'Postgres CONNECT_TIMEOUT errors per minute over the pool-health window',
  registers: [register]
});

// Enum-style gauge: exactly one verdict carries 1, the rest carry 0. Modelled as
// a label rather than a numeric code because the operational response differs per
// verdict and an alert must be able to name which — `pool-degraded` means restart
// the API (the pool cannot self-heal, #3214), `database-unreachable` means do NOT
// restart, the fault is downstream. Before the first evaluation, whenever the
// watchdog is disabled, and after a failed evaluation, ALL series stay 0.
//
// Note there is no `healthy` verdict to publish — the quiet one is
// `below-threshold`, because the underlying count is a floor and pool occupancy
// is never observed. Alert on `verdict="pool-degraded" == 1`, never on the
// negation of a healthy series.
const dbPoolHealthGauge = new Gauge({
  name: 'breeze_db_pool_health',
  help: '1 for the pool-health watchdog current verdict, 0 for the others (all 0 before the first evaluation)',
  labelNames: ['verdict'] as const,
  registers: [register]
});

// Freshness, without which the gauge above cannot be trusted. A watchdog that
// starts throwing every tick would otherwise leave its last verdict asserted
// indefinitely; `lastAssessment` is cleared on failure so the verdict series go
// to 0, and this timestamp is what lets an alert require recency rather than
// merely a value. 0 = never evaluated.
const dbPoolHealthLastCheckGauge = new Gauge({
  name: 'breeze_db_pool_health_last_check_timestamp_seconds',
  help: 'Unix time of the last completed pool-health evaluation (0 = never)',
  registers: [register]
});

// Gauges, not Counters, and therefore deliberately WITHOUT the `_total` suffix
// (which OpenMetrics reserves for counters). The underlying values are
// process-lifetime totals owned by dbPoolHealthMonitor and read absolutely on
// each scrape, so there is no per-event increment to drive a Counter with.
const dbPoolHealthCheckFailuresGauge = new Gauge({
  name: 'breeze_db_pool_health_check_failures',
  help: 'Pool-health evaluations that threw before producing a verdict, since process start',
  registers: [register]
});

// Each failed close is a probe socket that may have been leaked — against the
// database the watchdog is diagnosing. Surfaced so the watchdog cannot quietly
// become a contributor to connection exhaustion.
const dbPoolHealthProbeCloseFailuresGauge = new Gauge({
  name: 'breeze_db_pool_health_probe_close_failures',
  help: 'Pool-health probe clients whose end() failed since process start, each a possible leaked connection',
  registers: [register]
});

// #6048 — wedged-backend detector series. `-1` is the "not observed" sentinel
// for the count, NOT 0: the failure being watched for is a slot silently
// disappearing, so an alert rule must be able to tell "zero wedged backends"
// from "the detector has never successfully looked". Alert on `>= 1`.
const dbWedgedBackendCountGauge = new Gauge({
  name: 'breeze_db_wedged_client_read_backends',
  help: 'Backends stuck active/ClientRead inside an open transaction past the threshold; -1 when not observed (#6048)',
  registers: [register]
});

const dbWedgedBackendOldestAgeGauge = new Gauge({
  name: 'breeze_db_wedged_client_read_backend_oldest_seconds',
  help: 'Transaction age of the oldest wedged active/ClientRead backend, in seconds (0 when none or not observed)',
  registers: [register]
});

const dbWedgedBackendLastSuccessGauge = new Gauge({
  name: 'breeze_db_wedged_backend_scan_last_success_seconds',
  help: 'Unix time of the last SUCCESSFUL wedged-backend scan; 0 when the detector has never succeeded',
  registers: [register]
});

const dbWedgedBackendScanFailuresGauge = new Gauge({
  name: 'breeze_db_wedged_backend_scan_failures',
  help: 'Wedged-backend scans that failed before producing a count, since process start',
  registers: [register]
});

// The REPAIR path's own series. Without these, a reclaimer that has been broken
// for days looks identical to one that has had nothing to do — which is the
// same three-day-invisible failure #6048 was filed for, one layer up. Alert on
// `_failures` rising while `breeze_db_wedged_client_read_backends` stays high.
const dbWedgedBackendReclaimTerminatedGauge = new Gauge({
  name: 'breeze_db_wedged_backend_reclaim_terminated_total',
  help: 'Backends this process has signalled with pg_terminate_backend to reclaim a wedged pool slot (#6048)',
  registers: [register]
});

const dbWedgedBackendReclaimFailuresGauge = new Gauge({
  name: 'breeze_db_wedged_backend_reclaim_failures',
  help: 'Reclamation passes that failed before terminating anything, since process start',
  registers: [register]
});

const dbWedgedBackendReclaimSkippedGauge = new Gauge({
  name: 'breeze_db_wedged_backend_reclaim_skipped_total',
  help: 'Reclamation requests declined by the single-flight guard or the retry floor',
  registers: [register]
});

const dbWedgedBackendSideCloseFailuresGauge = new Gauge({
  name: 'breeze_db_wedged_backend_side_client_close_failures',
  help: 'Wedged-backend side connections whose end() failed, each a possible leaked connection',
  registers: [register]
});

// #8143 - request-pool admission. Permits, not connections: bare-pool queries
// are not gated (db/poolAdmission.ts). The five size series read -1 in a
// process with no request pool, so "no pool" can never read as "pool empty".
const dbPoolAdmissionPermitsGauge = new Gauge({
  name: 'breeze_db_pool_admission_permits',
  help: 'Transaction permits configured for the request pool (DB_POOL_MAX); -1 when this process has no request pool',
  registers: [register]
});
const dbPoolAdmissionInUseGauge = new Gauge({
  name: 'breeze_db_pool_admission_in_use',
  help: 'Transaction permits currently held, including permits held by abandoned transactions; -1 when no request pool',
  registers: [register]
});
const dbPoolAdmissionWaitingGauge = new Gauge({
  name: 'breeze_db_pool_admission_waiting',
  help: 'Requests waiting for a transaction permit; -1 when no request pool',
  registers: [register]
});
const dbPoolAdmissionAbandonedGauge = new Gauge({
  name: 'breeze_db_pool_admission_abandoned',
  help: 'Permits held by transactions abandoned at their RLS prologue deadline or pool-acquire expiry and not yet settled; -1 when no request pool',
  registers: [register]
});
const dbPoolAdmissionEffectivePermitsGauge = new Gauge({
  name: 'breeze_db_pool_admission_effective_permits',
  help: 'Permits minus abandoned permits: the pool size the gate can actually hand out; -1 when no request pool',
  registers: [register]
});
const dbPoolAdmissionCancelledWaitersGauge = new Gauge({
  name: 'breeze_db_pool_admission_cancelled_waiters_total',
  help: 'Requests that left the admission queue at acquire expiry and never reached the driver; monotonic',
  registers: [register]
});
const dbPoolAdmissionAbandonedTotalGauge = new Gauge({
  name: 'breeze_db_pool_admission_abandoned_total',
  help: 'Permits abandoned at an RLS prologue deadline or pool-acquire expiry since process start; monotonic',
  registers: [register]
});
const dbPoolAdmissionAbandonedReturnedGauge = new Gauge({
  name: 'breeze_db_pool_admission_abandoned_returned_total',
  help: 'Abandoned permits returned, by how: rollback (late statement completed) or connection-closed (reclaimed); monotonic',
  labelNames: ['how'] as const,
  registers: [register]
});
// #8840 - pool lanes. `lane` is a bounded enum (interactive|agent|background).
// -1 when this process has no request pool, as above.
const dbPoolLaneInUseGauge = new Gauge({
  name: 'breeze_db_pool_lane_in_use',
  help: 'Transaction permits held, by the lane they are charged to (interactive, agent, background); -1 when no request pool',
  labelNames: ['lane'] as const,
  registers: [register]
});
const dbPoolLaneWaitingGauge = new Gauge({
  name: 'breeze_db_pool_lane_waiting',
  help: 'Requests waiting for a transaction permit, by lane; -1 when no request pool',
  labelNames: ['lane'] as const,
  registers: [register]
});
const dbPoolLaneGrantWaitP95Gauge = new Gauge({
  name: 'breeze_db_pool_lane_grant_wait_p95_seconds',
  help: 'p95 wait of permits granted in the admission wait-stats window (POOL_WAIT_STATS_WINDOW_MS), by lane; 0 with no grants',
  labelNames: ['lane'] as const,
  registers: [register]
});
const dbPoolInteractiveReserveGauge = new Gauge({
  name: 'breeze_db_pool_interactive_reserve',
  help: 'Permits held back for interactive (console/API) work that agent and background work never take (DB_POOL_INTERACTIVE_RESERVE); -1 when no request pool',
  registers: [register]
});
const dbPoolAcquireTimeoutsGauge = new Gauge({
  name: 'breeze_db_pool_acquire_timeouts_total',
  help: 'Requests that hit DB_POOL_ACQUIRE_TIMEOUT_MS (#8229), by whether the timer fired late (event-loop stall); monotonic',
  labelNames: ['timer'] as const,
  registers: [register]
});
const dbPrologueDeadlineExpiriesGauge = new Gauge({
  name: 'breeze_db_prologue_deadline_expiries_total',
  help: 'RLS GUC prologue deadlines that expired, by whether the timer fired late (event-loop stall); monotonic',
  labelNames: ['timer'] as const,
  registers: [register]
});

// #11732: the database storage alerts (monitoring/rules/breeze-rules.yml,
// `breeze-database-storage`). Both are read at scrape time from in-memory
// values, so they need no seeding and survive resetMetrics().
// The flag comes from the read-only session recovery monitor (a pooled
// `transaction_read_only` read every 30 s) and the readiness probe. It stays 1
// until the sessions opened while read-only are recycled.
new Gauge({
  name: 'breeze_db_read_only',
  help: '1 while this process has observed its database pool read-only (default_transaction_read_only = on, or a standby), else 0',
  registers: [register],
  collect() {
    this.set(isPoolObservedReadOnly() ? 1 : 0);
  },
});
// #13611: top-level transactions this process opened, by the label of the code
// path that opened them. A joined (nested) context is not counted, so the sum
// tracks this process's share of Postgres xact_commit. Label set is bounded in
// db/dbContextCounts.ts (cap, overflow -> `other`).
new Counter({
  name: 'breeze_db_contexts_total',
  help: 'Top-level database transactions opened by this process, by context label and scope; monotonic',
  labelNames: ['label', 'scope'] as const,
  registers: [register],
  collect() {
    this.reset();
    for (const row of getDbContextCounts()) this.inc({ label: row.label, scope: row.scope }, row.count);
  },
});
new Counter({
  name: 'breeze_db_disk_full_errors_total',
  help: 'Console calls this process made that carried a Postgres SQLSTATE 53100 (disk_full) error; monotonic',
  registers: [register],
  collect() {
    this.reset();
    this.inc(getDiskFullErrorsLogged());
  },
});

// #13913: automatic statement preparation (DB_AUTO_PREPARE). Read at scrape
// time from db/autoPrepare.ts; all zero when the flag is off.
new Gauge({
  name: 'breeze_db_auto_prepare_enabled',
  help: '1 when DB_AUTO_PREPARE=on in this process, else 0',
  registers: [register],
  collect() {
    this.set(getProcessAutoPrepareAdmission()?.callback ? 1 : 0);
  },
});
new Gauge({
  name: 'breeze_db_auto_prepare_admitted_statements',
  help: 'SQL texts admitted for automatic preparation (never decreases; capped by DB_AUTO_PREPARE_MAX_STATEMENTS)',
  registers: [register],
  collect() {
    this.set(getProcessAutoPrepareAdmission()?.snapshot().admitted ?? 0);
  },
});
new Gauge({
  name: 'breeze_db_auto_prepare_candidate_statements',
  help: 'SQL texts being counted toward admission (capped at 5000; 0 once the statement cap is reached)',
  registers: [register],
  collect() {
    this.set(getProcessAutoPrepareAdmission()?.snapshot().candidates ?? 0);
  },
});
new Gauge({
  name: 'breeze_db_auto_prepare_cap_saturated',
  help: '1 when the cap is full: statements = DB_AUTO_PREPARE_MAX_STATEMENTS admitted, candidates = counting map full',
  labelNames: ['cap'] as const,
  registers: [register],
  collect() {
    const snapshot = getProcessAutoPrepareAdmission()?.snapshot();
    this.set({ cap: 'statements' }, snapshot?.statementCapReached ? 1 : 0);
    this.set({ cap: 'candidates' }, snapshot?.candidateCapReached ? 1 : 0);
  },
});
new Counter({
  name: 'breeze_db_auto_prepare_executions_total',
  help: 'Unnamed drizzle executions seen by the admission callback, by whether they were sent prepared; monotonic',
  labelNames: ['prepared'] as const,
  registers: [register],
  collect() {
    this.reset();
    const snapshot = getProcessAutoPrepareAdmission()?.snapshot();
    const prepared = snapshot?.preparedExecutionsTotal ?? 0;
    this.inc({ prepared: 'true' }, prepared);
    this.inc({ prepared: 'false' }, (snapshot?.executionsTotal ?? 0) - prepared);
  },
});

/**
 * Seeds every series above so a dashboard or alert rule referencing them is
 * never querying a metric that does not exist yet. Idempotent — safe to call
 * again after `metricsRegistry.resetMetrics()`.
 */
export function initializeRuntimeMetricDefaults(): void {
  nodejsVersionInfoGauge.labels(process.version).set(1);
  processStartTimeGauge.set(Math.floor(Date.now() / 1000 - process.uptime()));
  // Publish the event-loop series from process start so a dashboard or alert
  // rule referencing them is never querying a metric that does not exist yet.
  eventLoopMonitoredGauge.set(0);
  eventLoopLagMaxGauge.set(0);
  eventLoopLagWindowMaxGauge.set(0);
  eventLoopLagWindowMeanGauge.set(0);
  eventLoopStarvedGauge.set(0);
  // #3214. Seeded at 0 for the same reason: an alert on the connect-timeout rate
  // must not silently match nothing on an instance that has not yet timed out.
  dbConnectTimeoutsTotal.labels('event-loop-starvation').inc(0);
  dbConnectTimeoutsTotal.labels('connectivity').inc(0);
  dbConnectTimeoutsTotal.labels('unknown').inc(0);
  dbConnectTimeoutRateGauge.set(0);
  for (const verdict of DB_POOL_HEALTH_VERDICTS) {
    dbPoolHealthGauge.labels(verdict).set(0);
  }
  dbPoolHealthLastCheckGauge.set(0);
  dbPoolHealthCheckFailuresGauge.set(0);
  dbPoolHealthProbeCloseFailuresGauge.set(0);
  // -1, not 0 — see the gauge declaration. Seeding this at 0 would publish
  // "no wedged backends" from process start on an instance that has never run
  // a scan, which is exactly the false all-clear this module refuses to emit.
  dbWedgedBackendCountGauge.set(-1);
  dbWedgedBackendOldestAgeGauge.set(0);
  dbWedgedBackendLastSuccessGauge.set(0);
  dbWedgedBackendScanFailuresGauge.set(0);
  dbWedgedBackendReclaimTerminatedGauge.set(0);
  dbWedgedBackendReclaimFailuresGauge.set(0);
  dbWedgedBackendReclaimSkippedGauge.set(0);
  dbWedgedBackendSideCloseFailuresGauge.set(0);
  updateDbPoolAdmissionMetrics();
}

/**
 * #3214. The stats module is a zero-import leaf (it sits in the graph of
 * services/sentry.ts), so the Prometheus counter is pushed IN from here rather
 * than pulled by it — same inversion as setConnectTimeoutClassifier.
 *
 * Bound at module load rather than by a caller, because the recorder is a
 * single global slot: leaving it to each entrypoint meant the worker role
 * (which never loads `routes/metrics.ts`) counted no CONNECT_TIMEOUTs at all,
 * while `db/dbPoolHealthMonitor.ts` — running in that same process — was
 * alerting on the rate derived from them.
 *
 * Also EXPORTED and re-called from `routes/metrics.ts`'s `bindMetricsRecorders`
 * because `__resetDbConnectTimeoutStatsForTests()` nulls the recorder slot, and
 * `resetMetricsForTesting()` is what tests rely on to put it back. Idempotent:
 * the slot is overwritten, never appended to.
 */
export function bindRuntimeMetricsRecorders(): void {
  setDbConnectTimeoutMetricsRecorder({
    onConnectTimeout: (cause) => {
      dbConnectTimeoutsTotal.labels(cause).inc();
    },
  });
}

/**
 * Republishes the watchdog's latest verdict (#3214). Read on scrape rather than
 * pushed on evaluation so a scrape always reflects the most recent check even if
 * the watchdog interval and the scrape interval differ.
 *
 * The rate is recomputed here over the SAME window the watchdog uses, so the
 * gauge and the log warning cannot disagree. When no verdict exists yet, every
 * verdict series is left at 0 — see the gauge's declaration for why "not
 * observed" must not collapse into "healthy".
 */
function updateDbPoolHealthMetrics(): void {
  dbConnectTimeoutRateGauge.set(getDbConnectTimeoutStats(getDbPoolHealthWindowMs()).ratePerMin);
  const assessment = getLastDbPoolHealthAssessment();
  for (const verdict of DB_POOL_HEALTH_VERDICTS) {
    dbPoolHealthGauge.labels(verdict).set(assessment?.verdict === verdict ? 1 : 0);
  }
  dbPoolHealthLastCheckGauge.set(assessment ? Math.floor(assessment.at / 1000) : 0);
  dbPoolHealthCheckFailuresGauge.set(getDbPoolHealthCheckFailures());
  dbPoolHealthProbeCloseFailuresGauge.set(getDbPoolHealthProbeCloseFailures());
  updateWedgedBackendMetrics();
}

/**
 * Republishes the #6048 wedged-backend detector. Three series, not one, because
 * a single count cannot distinguish the three states that matter:
 *
 *   - `…_count` is the number of backends stuck active/ClientRead. It is set to
 *     -1 — NOT 0 — whenever the detector has not produced a successful reading,
 *     so "we have not looked" can never be alerted on (or ignored) as "there is
 *     nothing there". Alert on `>= 1`, never on `!= 0`.
 *   - `…_last_success_seconds` says when the count was last actually measured,
 *     so a stale reading is visible as staleness rather than as health.
 *   - `…_scan_failures` counts scans that never produced a count at all.
 *
 * Pids deliberately never become labels — unbounded cardinality, and they are
 * already on the console line where an operator can act on them.
 */
function updateWedgedBackendMetrics(): void {
  const observation = getLastWedgedBackendObservation();
  dbWedgedBackendCountGauge.set(observation?.count ?? -1);
  dbWedgedBackendOldestAgeGauge.set(observation?.oldestAgeSeconds ?? 0);
  dbWedgedBackendLastSuccessGauge.set(Math.floor(getLastWedgedBackendScanSuccessAt() / 1000));
  dbWedgedBackendScanFailuresGauge.set(getWedgedBackendScanFailures());
  dbWedgedBackendReclaimTerminatedGauge.set(getWedgedBackendReclaimTerminatedTotal());
  dbWedgedBackendReclaimFailuresGauge.set(getWedgedBackendReclaimFailures());
  dbWedgedBackendReclaimSkippedGauge.set(getWedgedBackendReclaimSkipCount());
  dbWedgedBackendSideCloseFailuresGauge.set(getWedgedBackendSideClientCloseFailures());
}

function updateEventLoopMetrics(): void {
  const stats = getEventLoopLagStats();
  const latest = readLatestEventLoopLag();
  eventLoopMonitoredGauge.set(stats.monitored ? 1 : 0);
  // `worstLagMs` on both, rather than the sampled max: it folds in a stall that
  // is still in flight and has therefore not been recorded as a sample yet. A
  // scrape landing mid-stall must not report the loop as healthy.
  eventLoopLagMaxGauge.set(latest.worstLagMs / 1000);
  eventLoopLagWindowMaxGauge.set(stats.worstLagMs / 1000);
  eventLoopLagWindowMeanGauge.set(stats.meanLagMs / 1000);
  // Uses the RAW EVENT_LOOP_STARVATION_WARN_MS, not the connect-window cap that
  // services/postgresConnectTimeout.ts applies. Deliberate: this gauge tracks
  // "is the loop unhealthy by the operator's own definition", whereas the cap
  // exists solely so a raised warn threshold cannot mis-attribute a specific
  // Postgres timeout. With EVENT_LOOP_STARVATION_WARN_MS above 10s the two can
  // disagree for the same stall — the gauge reads 0 while Sentry says
  // event-loop-starvation — and that is the intended reading of each.
  eventLoopStarvedGauge.set(
    latest.monitored && latest.worstLagMs >= stats.starvationThresholdMs ? 1 : 0,
  );
}

/** #8143. Read on scrape from the registered gate and the deadline totals. */
function updateDbPoolAdmissionMetrics(): void {
  const gate = getRequestPoolAdmission();
  const snapshot = gate?.snapshot();
  dbPoolAdmissionPermitsGauge.set(snapshot?.permits ?? -1);
  dbPoolAdmissionInUseGauge.set(snapshot?.inUse ?? -1);
  dbPoolAdmissionWaitingGauge.set(snapshot?.waiting ?? -1);
  dbPoolAdmissionAbandonedGauge.set(snapshot?.abandoned ?? -1);
  dbPoolAdmissionEffectivePermitsGauge.set(snapshot?.effectivePermits ?? -1);
  dbPoolInteractiveReserveGauge.set(snapshot?.interactiveReserve ?? -1);
  const laneWaits = gate?.laneWaitStats();
  for (const lane of POOL_LANES) {
    dbPoolLaneInUseGauge.labels(lane).set(snapshot?.lanes[lane].inUse ?? -1);
    dbPoolLaneWaitingGauge.labels(lane).set(snapshot?.lanes[lane].waiting ?? -1);
    dbPoolLaneGrantWaitP95Gauge.labels(lane).set((laneWaits?.[lane].grantWaitP95Ms ?? 0) / 1000);
  }
  const totals = gate?.totals();
  dbPoolAdmissionCancelledWaitersGauge.set(totals?.cancelledWaiters ?? 0);
  dbPoolAdmissionAbandonedTotalGauge.set(totals?.abandoned ?? 0);
  for (const how of ABANDONED_RETURN_KINDS) {
    dbPoolAdmissionAbandonedReturnedGauge.labels(how).set(totals?.abandonedReturned[how] ?? 0);
  }
  const expiries = getDeadlineExpiryTotals();
  for (const timer of TIMER_LATENESS_VALUES) {
    dbPoolAcquireTimeoutsGauge.labels(timer).set(expiries.acquire[timer]);
    dbPrologueDeadlineExpiriesGauge.labels(timer).set(expiries.prologue[timer]);
  }
}

/**
 * Refreshes every read-on-scrape series here. Both entrypoints call this
 * immediately before rendering the registry.
 */
export function updateRuntimeMetrics(): void {
  processStartTimeGauge.set(Math.floor(Date.now() / 1000 - process.uptime()));
  updateEventLoopMetrics();
  updateDbPoolHealthMetrics();
  updateDbPoolAdmissionMetrics();
}

initializeRuntimeMetricDefaults();
bindRuntimeMetricsRecorders();
