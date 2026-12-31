/**
 * Start-up pass that rewrites the org-access row-security policies of a fixed
 * list of tables so they evaluate the caller's tenant context once per
 * statement.
 *
 * The API launches it detached at the very end of bootstrap(), after the HTTP
 * server is listening, workers are initialised and signal handlers are
 * installed. It can leave tables unconverted but can never fail, block or
 * delay a boot: every error is caught, logged and turned into an outcome, and
 * `done` never rejects. A table that is in use is skipped and retried at the
 * next start.
 *
 * The pass opens ONE dedicated connection with the migration role's URL,
 * sends its session settings in the startup packet (never with SET), checks
 * the session is writable, READ COMMITTED and kept those settings, takes a
 * session advisory lock so only one replica runs it, checks the session is
 * still the same backend, and then CALLs
 * public.breeze_policy_predicates_converge with the list function
 * public.breeze_policy_predicate_canary_tables(). The procedure commits after
 * each table, so it must not run inside a transaction block, and it ends its
 * pass when cancelled.
 *
 * Switch: DB_POLICY_STATEMENT_CONTEXT_DISABLED (1/true/yes/on) skips it.
 * AUTO_MIGRATE=false skips it too; the operator runs the CALL by hand (see the
 * upgrade notes). Log lines: `[policy-predicates] <event> <one-line JSON>`.
 * A failed pass is also reported once to the error tracker, with its stage
 * and SQLSTATE only.
 */
import postgres from 'postgres';
import { breezeRole, type BreezeRole } from '../config/env';
import { captureException } from '../services/sentry';

export interface PolicyPredicatePassConfig {
  enabled: boolean;
  autoMigrate: boolean;
  databaseUrl: string | undefined;
}

export interface PolicyPredicatePassConnection {
  /** Parameterless, simple protocol. */
  query<T extends object>(text: string): Promise<T[]>;
  /** Parameterless, simple protocol; cancel() asks the server to cancel it. */
  call(text: string): { result: Promise<void>; cancel(): void };
  end(timeoutSeconds: number): Promise<void>;
}

export interface PolicyPredicateNotice { message: string; code?: string }

/** The pass's own backend, as its session check read it. */
export interface PolicyPredicatePassBackend {
  pid: number;
  /** pg_stat_activity.backend_start in microseconds since the epoch, as text. */
  backendStart: string | null;
  database: string;
  /** As the server sees it: DATABASE_URL can override the name the pass sends. */
  applicationName: string;
}

export interface PolicyPredicatePassFailure { stage: string; sqlstate: string | null }

export interface PolicyPredicatePassOptions {
  role?: BreezeRole;
  config?: Partial<PolicyPredicatePassConfig>;
  connect?: (url: string, onNotice: (n: PolicyPredicateNotice) => void) => PolicyPredicatePassConnection;
  terminate?: (url: string, backend: PolicyPredicatePassBackend) => Promise<void>;
  /** Called at most once, for a failed pass. Default: the error tracker. */
  report?: (failure: PolicyPredicatePassFailure) => void;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: () => number;
  watchdogMs?: number;
  stopWaitMs?: number;
}

export type PolicyPredicatePassOutcome =
  | { status: 'disabled' | 'auto_migrate_off' | 'no_database_url' | 'worker_role' | 'stopped_before_start'
             | 'read_only' | 'locked_elsewhere' | 'not_session_affine' | 'empty_list' }
  | { status: 'not_read_committed'; isolation: string }
  | { status: 'routines_missing'; missing: string[] }
  | { status: 'completed'; durationMs: number; listed: number; converted: number | null; skipped: number | null;
      remainingTables: number | null; remainingPolicies: number | null; sqlstates: Record<string, number>; cancelled: boolean }
  | { status: 'failed'; durationMs: number; stage: string; sqlstate: string | null; message: string;
      sqlstates: Record<string, number> };

export interface PolicyPredicatePassHandle {
  /** Never rejects. */
  done: Promise<PolicyPredicatePassOutcome>;
  /** Idempotent, never rejects. */
  stop(): Promise<void>;
}

const LOG_PREFIX = '[policy-predicates]';
const APPLICATION_NAME = 'breeze-policy-predicates';
/**
 * Session settings, sent as startup parameters so they belong to this one
 * session and nothing is SET on a backend another client could later get.
 * statement_timeout 0: the procedure keeps its own 60 s budget and the pass
 * its watchdog. client_min_messages notice: the procedure reports every table
 * through notices. The keepalives and the connection check let the server
 * notice a client that vanished without closing its socket, so the session,
 * and the advisory lock with it, ends within about a minute.
 * The marker is a parameter no pooler tracks by default. PgBouncer, in
 * session and transaction mode alike, refuses startup parameters it does not
 * track (SQLSTATE 08P01, "unsupported startup parameter"): the pass then
 * fails at its session check, before any lock. A pooler told to ignore them
 * drops them, and the session check, seeing no marker, stops the pass there.
 * A pooler that forwards every startup parameter is not detected by this;
 * the lock-and-pid affinity check below is then the only guard. postgres.js leaves falsy values out of the startup packet:
 * every value here is a non-empty string.
 */
const SESSION_PARAMETERS = {
  application_name: APPLICATION_NAME,
  statement_timeout: '0',
  client_min_messages: 'notice',
  tcp_keepalives_idle: '30',
  tcp_keepalives_interval: '10',
  tcp_keepalives_count: '3',
  client_connection_check_interval: '5s',
  'breeze_policy_pass.session': 'on',
} as const;
const NOT_SESSION_AFFINE = 'the pass needs DATABASE_URL to reach PostgreSQL directly (see the upgrade notes)';
const DISABLE_FLAG = 'DB_POLICY_STATEMENT_CONTEXT_DISABLED';
const LOCK = "hashtextextended('breeze-policy-predicates-pass', 0)";
const CALL_TEXT = 'CALL public.breeze_policy_predicates_converge(public.breeze_policy_predicate_canary_tables())';
const MANUAL_STEP = 'see the upgrade notes (deploy/upgrades) for the command to run after migrating';
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const ROUTINES = {
  converge: 'public.breeze_policy_predicates_converge(regclass[],text,interval,integer)',
  list: 'public.breeze_policy_predicate_canary_tables()',
  remaining: 'public.breeze_policy_predicates_remaining(regclass[])',
} as const;

type Mapped =
  | { event: 'table'; fields: Record<string, string> }
  | { event: 'ledger_write_failed' | 'stopped'; fields: Record<string, string> }
  | { event: 'summary'; converted: number; skipped: number; remainingTables: number | null; sqlstate?: string }
  | { event: 'not_read_committed' }
  | { event: 'notice'; fields: { message: string } };

const NOTICE = 'breeze_policy_predicates_converge';

function mapPolicyPredicateNotice(message: string): Mapped {
  let m: RegExpExecArray | null;
  if ((m = new RegExp(`^${NOTICE}: skipped (.+?) \\(SQLSTATE ([0-9A-Z]{5}): (.*)\\); a later pass retries it$`, 's').exec(message))) {
    return { event: 'table', fields: { table: m[1]!, outcome: 'skipped', sqlstate: m[2]!, message: m[3]! } };
  }
  if ((m = new RegExp(`^${NOTICE}: skipped (.+); no policy on it can be changed$`, 's').exec(message))) {
    return { event: 'table', fields: { table: m[1]!, outcome: 'nothing_to_change' } };
  }
  if ((m = new RegExp(`^${NOTICE}: skipped (.+); the rewriter changed no policy$`, 's').exec(message))) {
    return { event: 'table', fields: { table: m[1]!, outcome: 'unchanged' } };
  }
  if ((m = new RegExp(`^${NOTICE}: could not record the skip of (.+?) in the ledger \\(SQLSTATE ([0-9A-Z]{5}): (.*)\\)$`, 's').exec(message))) {
    return { event: 'ledger_write_failed', fields: { table: m[1]!, sqlstate: m[2]!, message: m[3]! } };
  }
  if ((m = new RegExp(`^${NOTICE}: stopped; the next table could not be read \\(SQLSTATE ([0-9A-Z]{5}): (.*)\\)$`, 's').exec(message))) {
    return { event: 'stopped', fields: { sqlstate: m[1]!, message: m[2]! } };
  }
  if ((m = new RegExp(`^${NOTICE}: (\\d+) tables converted, (\\d+) tables skipped, (\\d+) tables remaining$`).exec(message))) {
    return { event: 'summary', converted: Number(m[1]), skipped: Number(m[2]), remainingTables: Number(m[3]) };
  }
  if ((m = new RegExp(`^${NOTICE}: (\\d+) tables converted, (\\d+) tables skipped; the tables remaining could not be read \\(SQLSTATE ([0-9A-Z]{5}): .*\\)$`, 's').exec(message))) {
    return { event: 'summary', converted: Number(m[1]), skipped: Number(m[2]), remainingTables: null, sqlstate: m[3]! };
  }
  if (message === `${NOTICE} must run in a read committed session; no table was converted`) {
    return { event: 'not_read_committed' };
  }
  return { event: 'notice', fields: { message } };
}

function readConfig(): PolicyPredicatePassConfig {
  return {
    enabled: !TRUTHY.has((process.env.DB_POLICY_STATEMENT_CONTEXT_DISABLED ?? '').trim().toLowerCase()),
    autoMigrate: process.env.AUTO_MIGRATE !== 'false',
    databaseUrl: process.env.DATABASE_URL || undefined,
  };
}

function connectWithPostgres(url: string, onNotice: (n: PolicyPredicateNotice) => void): PolicyPredicatePassConnection {
  // postgres.js reconnects silently on the next query after its socket
  // closes. That new session would not hold the advisory lock, so once the
  // first session is gone nothing more is sent.
  let closed = false;
  const open = () => {
    if (closed) throw Object.assign(new Error('the pass connection closed; its session is gone'), { code: '08006' });
  };
  const sql = postgres(url, {
    max: 1,
    max_lifetime: 0,
    idle_timeout: 0,
    connect_timeout: 10,
    prepare: false,
    onnotice: (n) => onNotice({ message: String(n.message ?? ''), code: n.code === undefined ? undefined : String(n.code) }),
    // The driver's type says statement_timeout is a number, but it drops a
    // falsy 0 from the startup packet; the string '0' is what reaches the server.
    connection: { ...SESSION_PARAMETERS } as unknown as Partial<postgres.ConnectionParameters>,
    onclose: () => { closed = true; },
  });
  return {
    async query<T extends object>(text: string): Promise<T[]> {
      open();
      return [...(await sql.unsafe(text))] as unknown as T[];
    },
    call(text: string) {
      open();
      const pending = sql.unsafe(text);
      const result = pending.then(() => undefined);
      return { result, cancel: () => { void Promise.resolve(pending.cancel()).catch(() => {}); } };
    },
    async end(timeoutSeconds: number) {
      await sql.end({ timeout: timeoutSeconds });
    },
  };
}

/**
 * Terminates the pass's own backend: the pid alone could have been reused, and
 * the application name can be overridden by DATABASE_URL, so the backend is
 * matched by pid, start time and database.
 */
async function terminateWithPostgres(url: string, backend: PolicyPredicatePassBackend): Promise<void> {
  const sql = postgres(url, {
    max: 1, max_lifetime: 0, idle_timeout: 0, connect_timeout: 2, prepare: false, onnotice: () => {},
    connection: { application_name: `${APPLICATION_NAME}-stop`, statement_timeout: 2000 },
  });
  try {
    await sql`SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity
               WHERE pid = ${backend.pid}
                 AND (EXTRACT(epoch FROM backend_start) * 1000000)::bigint::text = ${backend.backendStart}
                 AND datname = ${backend.database}`;
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}

function errorFields(error: unknown): { sqlstate: string | null; message: string } {
  const e = error as { code?: unknown; message?: unknown } | null;
  const code = e && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : null;
  const message = e && typeof e.message === 'string' ? e.message : String(error);
  return { sqlstate: code, message };
}

/** Resolves true when p settles within ms, false otherwise; never rejects. */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    p.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(true); });
  });
}

class Stage extends Error {
  constructor(readonly stage: string, readonly cause: unknown) { super(stage); }
}

class PolicyPredicatePassFailed extends Error {
  override name = 'PolicyPredicatePassFailed';
  constructor(stage: string, readonly code: string | undefined) {
    super(`start-up policy pass failed at stage ${stage}`);
  }
}

/** The stage (a fixed label) and SQLSTATE only: no driver message, URL, table or tenant data. */
function reportToErrorTracker({ stage, sqlstate }: PolicyPredicatePassFailure): void {
  captureException(new PolicyPredicatePassFailed(stage, sqlstate ?? undefined), undefined,
    { policy_pass_stage: stage }, { fingerprint: ['policy-predicate-pass', stage, sqlstate ?? 'none'] });
}

export function startPolicyPredicatePass(options: PolicyPredicatePassOptions = {}): PolicyPredicatePassHandle {
  const logger = options.logger ?? console;
  const now = options.now ?? Date.now;
  const watchdogMs = options.watchdogMs ?? 120_000;
  // stop() worst case is about 11 s: the cancel wait (5 s), then the
  // terminate step (at most 5 s), then closing the session at once and
  // waiting up to 1 s for the pass to settle.
  const stopWaitMs = options.stopWaitMs ?? 5_000;
  const connect = options.connect ?? connectWithPostgres;
  const terminate = options.terminate ?? terminateWithPostgres;
  const report = options.report ?? reportToErrorTracker;

  let stopRequested = false;
  let conn: PolicyPredicatePassConnection | null = null;
  let url: string | undefined;
  let backend: PolicyPredicatePassBackend | null = null;
  let activeCall: { result: Promise<void>; cancel(): void } | null = null;
  let aborting: Promise<void> | null = null;
  let cancelled = false;
  let stopping: Promise<void> | null = null;
  const sqlstates: Record<string, number> = {};
  const started = now();

  const emit = (level: 'log' | 'warn', event: string, fields: object) => {
    try {
      logger[level](`${LOG_PREFIX} ${event} ${JSON.stringify(fields)}`);
    } catch {
      // A logger failure must not reach the pass.
    }
  };
  const count = (code: string) => { sqlstates[code] = (sqlstates[code] ?? 0) + 1; };

  let summary: Extract<Mapped, { event: 'summary' }> | null = null;
  let procedureSaidNotReadCommitted = false;
  const onNotice = (n: PolicyPredicateNotice) => {
    try {
      const mapped = mapPolicyPredicateNotice(n.message);
      switch (mapped.event) {
        case 'table':
          if (mapped.fields.sqlstate) count(mapped.fields.sqlstate);
          emit('log', 'table', mapped.fields);
          break;
        case 'ledger_write_failed':
        case 'stopped':
          count(mapped.fields.sqlstate!);
          emit('warn', mapped.event, mapped.fields);
          break;
        case 'summary':
          if (mapped.sqlstate) count(mapped.sqlstate);
          summary = mapped;
          break;
        case 'not_read_committed':
          procedureSaidNotReadCommitted = true;
          break;
        default:
          emit('log', 'notice', mapped.fields);
      }
    } catch {
      // A malformed notice must not reach the pass.
    }
  };

  /** Cancel the running CALL; if it does not settle in time, terminate its backend and close. */
  const abortCall = (): Promise<void> => {
    if (aborting) return aborting;
    aborting = (async () => {
      const call = activeCall;
      if (!call) return;
      cancelled = true;
      try { call.cancel(); } catch { /* swallowed */ }
      if (await settlesWithin(call.result, stopWaitMs)) return;
      // Without a start time the backend cannot be told apart from a later one with the same pid.
      if (url && backend?.backendStart) {
        const target = backend;
        emit('warn', 'terminate', { pid: target.pid, applicationName: target.applicationName });
        const terminating = (async () => terminate(url!, target))();
        await settlesWithin(terminating, stopWaitMs);
      }
      try { await conn?.end(0); } catch { /* swallowed */ }
    })().catch(() => {});
    return aborting;
  };

  const step = async <T>(stage: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw new Stage(stage, error);
    }
  };
  const one = async <T extends object>(stage: string, text: string): Promise<T> =>
    step(stage, async () => {
      const rows = await conn!.query<T>(text);
      if (!rows[0]) throw new Error(`no row returned at ${stage}`);
      return rows[0];
    });

  const pass = async (): Promise<PolicyPredicatePassOutcome> => {
    // Nothing runs in the caller's tick: stop() called right after start wins.
    await Promise.resolve();

    let config: PolicyPredicatePassConfig;
    let role: BreezeRole;
    try {
      role = options.role ?? breezeRole();
      config = { ...readConfig(), ...options.config };
    } catch (error) {
      throw new Stage('config', error);
    }
    if (role === 'worker') {
      emit('log', 'worker_role', {});
      return { status: 'worker_role' };
    }
    if (!config.enabled) {
      emit('log', 'disabled', { flag: DISABLE_FLAG });
      return { status: 'disabled' };
    }
    if (!config.autoMigrate) {
      emit('log', 'auto_migrate_off', { flag: 'AUTO_MIGRATE', manual: MANUAL_STEP });
      return { status: 'auto_migrate_off' };
    }
    if (!config.databaseUrl) {
      emit('warn', 'no_database_url', { variable: 'DATABASE_URL' });
      return { status: 'no_database_url' };
    }
    if (stopRequested) {
      emit('log', 'stopped_before_start', {});
      return { status: 'stopped_before_start' };
    }
    url = config.databaseUrl;
    conn = await step('connect', async () => connect(config.databaseUrl!, onNotice));

    let locked = false;
    try {
      const session = await one<{
        ro: string; iso: string; pid: number | string; statement_timeout: string; client_min_messages: string;
        app: string; db: string; backend_start: string | null; marker: string | null;
      }>('session',
        "SELECT pg_catalog.current_setting('transaction_read_only') AS ro, "
        + "pg_catalog.current_setting('transaction_isolation') AS iso, pg_catalog.pg_backend_pid() AS pid, "
        + "pg_catalog.current_setting('statement_timeout') AS statement_timeout, "
        + "pg_catalog.current_setting('client_min_messages') AS client_min_messages, "
        + "pg_catalog.current_setting('application_name') AS app, pg_catalog.current_database() AS db, "
        + '(SELECT (EXTRACT(epoch FROM a.backend_start) * 1000000)::bigint::text '
        + 'FROM pg_catalog.pg_stat_activity a WHERE a.pid = pg_catalog.pg_backend_pid()) AS backend_start, '
        + "pg_catalog.current_setting('breeze_policy_pass.session', true) AS marker");
      const pid = Number(session.pid);
      backend = { pid, backendStart: session.backend_start ?? null, database: session.db, applicationName: session.app };
      if (session.ro === 'on') {
        emit('log', 'read_only', {});
        return { status: 'read_only' };
      }
      if (session.iso !== 'read committed') {
        emit('warn', 'not_read_committed', { isolation: session.iso });
        return { status: 'not_read_committed', isolation: session.iso };
      }
      if (session.marker !== SESSION_PARAMETERS['breeze_policy_pass.session']
        || session.statement_timeout !== SESSION_PARAMETERS.statement_timeout
        || session.client_min_messages !== SESSION_PARAMETERS.client_min_messages) {
        emit('warn', 'not_session_affine', {
          reason: `the session did not keep the settings sent at connect; ${NOT_SESSION_AFFINE}, `
            + 'and must not override statement_timeout or client_min_messages',
          marker: session.marker ?? null,
          statement_timeout: session.statement_timeout, client_min_messages: session.client_min_messages,
        });
        return { status: 'not_session_affine' };
      }
      if (stopRequested) return stoppedBeforeStart();

      const lock = await one<{ locked: boolean }>('lock', `SELECT pg_catalog.pg_try_advisory_lock(${LOCK}) AS locked`);
      if (!lock.locked) {
        emit('log', 'locked_elsewhere', {});
        return { status: 'locked_elsewhere' };
      }
      locked = true;

      const affinity = await one<{ pid: number | string; holds: boolean }>('affinity',
        'SELECT pg_catalog.pg_backend_pid() AS pid, EXISTS (SELECT 1 FROM pg_catalog.pg_locks '
        + "WHERE locktype = 'advisory' AND granted AND pid = pg_catalog.pg_backend_pid()) AS holds");
      if (Number(affinity.pid) !== pid || !affinity.holds) {
        emit('warn', 'not_session_affine', { reason: `the connection did not keep its session; ${NOT_SESSION_AFFINE}` });
        return { status: 'not_session_affine' };
      }

      const routines = await one<{ converge: boolean; list: boolean; remaining: boolean }>('routines',
        `SELECT pg_catalog.to_regprocedure('${ROUTINES.converge}') IS NOT NULL AS converge, `
        + `pg_catalog.to_regprocedure('${ROUTINES.list}') IS NOT NULL AS list, `
        + `pg_catalog.to_regprocedure('${ROUTINES.remaining}') IS NOT NULL AS remaining`);
      const missing = (Object.keys(ROUTINES) as Array<keyof typeof ROUTINES>)
        .filter((k) => !routines[k]).map((k) => ROUTINES[k]);
      if (missing.length > 0) {
        emit('warn', 'routines_missing', { missing });
        return { status: 'routines_missing', missing };
      }

      const list = await one<{ n: number | string | null }>('list',
        'SELECT pg_catalog.cardinality(public.breeze_policy_predicate_canary_tables()) AS n');
      const listed = Number(list.n ?? 0);
      if (!(listed > 0)) {
        emit('warn', 'empty_list', {});
        return { status: 'empty_list' };
      }
      // Checked with no await before the CALL is sent: a stop() from here on
      // finds activeCall set and cancels it.
      if (stopRequested) return stoppedBeforeStart();
      await step('call', async () => {
        const call = conn!.call(CALL_TEXT);
        activeCall = call;
        const watchdog = setTimeout(() => { void abortCall(); }, watchdogMs);
        try {
          await call.result;
        } finally {
          clearTimeout(watchdog);
          activeCall = null;
        }
      });

      if (procedureSaidNotReadCommitted) {
        emit('warn', 'not_read_committed', { isolation: 'read committed' });
        return { status: 'not_read_committed', isolation: 'read committed' };
      }

      let remainingPolicies: number | null = null;
      try {
        const r = await one<{ n: number | string | null }>('remaining',
          'SELECT public.breeze_policy_predicates_remaining(public.breeze_policy_predicate_canary_tables()) AS n');
        remainingPolicies = r.n === null ? null : Number(r.n);
      } catch {
        remainingPolicies = null;
      }

      const s = summary as Extract<Mapped, { event: 'summary' }> | null;
      const outcome = {
        status: 'completed' as const,
        durationMs: now() - started,
        listed,
        converted: s ? s.converted : null,
        skipped: s ? s.skipped : null,
        remainingTables: s ? s.remainingTables : null,
        remainingPolicies,
        sqlstates: { ...sqlstates },
        cancelled,
      };
      const { status: _status, durationMs, ...fields } = outcome;
      emit('log', 'summary', { durationMs, scope: 'listed', ...fields });
      return outcome;
    } finally {
      if (locked) {
        try { await conn.query(`SELECT pg_catalog.pg_advisory_unlock(${LOCK}) AS unlocked`); } catch { /* swallowed */ }
      }
      try { await conn.end(1); } catch { /* swallowed */ }
    }
  };

  const stoppedBeforeStart = (): PolicyPredicatePassOutcome => {
    emit('log', 'stopped_before_start', {});
    return { status: 'stopped_before_start' };
  };

  let reported = false;
  const reportOnce = (failure: PolicyPredicatePassFailure) => {
    if (reported) return;
    reported = true;
    try { report(failure); } catch { /* the tracker must not reach the pass */ }
  };

  const done: Promise<PolicyPredicatePassOutcome> = pass().catch((error: unknown) => {
    const stage = error instanceof Stage ? error.stage : 'unknown';
    const { sqlstate, message } = errorFields(error instanceof Stage ? error.cause : error);
    const outcome = { status: 'failed' as const, durationMs: now() - started, stage, sqlstate, message, sqlstates: { ...sqlstates } };
    // A connection pooler refused the session settings sent at connect.
    const refused = stage === 'session' && sqlstate === '08P01' && /unsupported startup parameter/i.test(message);
    emit('warn', 'failed', {
      stage, sqlstate, message, durationMs: outcome.durationMs, sqlstates: outcome.sqlstates,
      ...(refused ? { hint: `the endpoint refused the session settings sent at connect; ${NOT_SESSION_AFFINE}` } : {}),
    });
    reportOnce({ stage, sqlstate });
    return outcome;
  }).catch(() => {
    reportOnce({ stage: 'unknown', sqlstate: null });
    return { status: 'failed' as const, durationMs: 0, stage: 'unknown', sqlstate: null, message: 'unknown', sqlstates: {} };
  });

  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    stopRequested = true;
    stopping = (async () => {
      if (activeCall) {
        await abortCall();
        await settlesWithin(done, 1_000);
        return;
      }
      // No CALL yet, and none can start: the pass checks stopRequested, with
      // no await in between, right before it sends the CALL.
      if (await settlesWithin(done, stopWaitMs)) return;
      try { await conn?.end(0); } catch { /* swallowed */ }
    })().catch(() => {});
    return stopping;
  };

  return { done, stop };
}
