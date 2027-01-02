/**
 * The start-up policy pass against a real database: a disposable database
 * migrated by the real autoMigrate(), so restoring and holding the listed
 * tables here never touches the shared integration database.
 */
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPolicyPredicatePass, type PolicyPredicatePassOutcome } from '../../db/policyPredicatePass';
import { dependentRelations, THREE_ARG } from './policyPredicateCatalog';
import {
  canary, createMigratedScratchDatabase, holdLocks, remainingIn, type ScratchDatabase,
} from './policyPredicateScratchDatabase';

const APP_NAME = 'breeze-policy-predicates';
const LOCK_KEY = 'breeze-policy-predicates-pass';
// The pass's own limit on each wait for a table lock. A statement queued
// behind the pass waits for at most two such waits while the table is held.
const PASS_LOCK_TIMEOUT = '250ms';
// The queued write's limit: room for a slow machine, far below a hang.
const QUEUED_WRITE_TIMEOUT_MS = 5_000;

let scratch: ScratchDatabase;
let listed: string[];
let threeArgBefore: string[];

function makeLogger() {
  const lines: string[] = [];
  return { lines, log: (l: string) => { lines.push(l); }, warn: (l: string) => { lines.push(l); } };
}

function start(logger = makeLogger(), extra: { stopWaitMs?: number } = {}) {
  const handle = startPolicyPredicatePass({
    role: 'all',
    config: { enabled: true, autoMigrate: true, databaseUrl: scratch.url },
    logger,
    ...extra,
  });
  return { handle, logger };
}

async function run(logger = makeLogger()): Promise<PolicyPredicatePassOutcome> {
  return start(logger).handle.done;
}

/** Bring every listed table back to the one-argument form, as the owner. */
async function perRowCanary(): Promise<void> {
  const c = postgres(scratch.url, { max: 1, onnotice: () => {} });
  try {
    await c.unsafe(
      "CALL public.breeze_policy_predicates_converge(public.breeze_policy_predicate_canary_tables(), 'per_row')",
    );
  } finally {
    await c.end({ timeout: 5 });
  }
  expect(await remainingIn(scratch.owner, listed)).toBeGreaterThan(0);
}

async function backendsNamed(name: string): Promise<number[]> {
  const rows = await scratch.owner<{ pid: number }[]>`
    SELECT pid FROM pg_catalog.pg_stat_activity WHERE application_name = ${name} AND pid <> pg_backend_pid()`;
  return rows.map((r) => r.pid);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

/** True when no session holds the pass's advisory lock (checked by taking and releasing it). */
async function advisoryLockFree(): Promise<boolean> {
  const c = postgres(scratch.url, { max: 1, onnotice: () => {} });
  try {
    const [row] = await c<{ got: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtextextended(${LOCK_KEY}, 0)) AS got`;
    if (row!.got) await c`SELECT pg_advisory_unlock(hashtextextended(${LOCK_KEY}, 0))`;
    return row!.got;
  } finally {
    await c.end({ timeout: 5 });
  }
}

/**
 * Set a database default for new sessions around fn. The setting and the reset
 * go through one session opened before the change, so the reset still works
 * when the setting makes new sessions read-only.
 */
async function withDatabaseSetting(name: string, value: string, fn: () => Promise<void>): Promise<void> {
  const c = postgres(scratch.url, { max: 1, onnotice: () => {} });
  try {
    await c`SELECT 1`;
    await c.unsafe(`ALTER DATABASE "${scratch.name}" SET ${name} = ${value}`);
    try {
      await fn();
    } finally {
      await c.unsafe(`ALTER DATABASE "${scratch.name}" RESET ${name}`);
    }
  } finally {
    await c.end({ timeout: 5 });
  }
}

beforeAll(async () => {
  scratch = await createMigratedScratchDatabase('breeze_test_policy_pass');
  listed = await canary(scratch.owner);
  threeArgBefore = (await dependentRelations(scratch.owner, THREE_ARG)).map((r) => r.name);
}, 600_000);

afterAll(async () => {
  await scratch?.drop();
}, 60_000);

describe('start-up policy pass', () => {
  it('the scratch database starts with the listed tables in the one-argument form', async () => {
    expect(listed).toEqual(expect.arrayContaining([
      'public.devices', 'public.metric_rollups', 'public.device_custom_field_values', 'public.organizations',
      'public.device_patches', 'public.discovered_assets', 'public.snmp_devices', 'public.network_monitors',
      'public.discovery_jobs', 'public.discovery_profiles', 'public.sites', 'public.alerts', 'public.tickets',
      'public.device_vulnerabilities', 'public.device_hardware', 'public.device_network', 'public.device_group_memberships',
      'public.remote_sessions', 'public.security_status', 'public.script_executions', 'public.device_reliability',
      'public.user_notifications',
      'public.security_posture_snapshots', 'public.security_threats', 'public.backup_jobs',
      'public.elevation_requests', 'public.sensitive_data_findings', 'public.security_agent_device_status',
      'public.automation_policy_compliance', 'public.device_patch_compliance', 'public.ai_agent_runs',
      'public.device_software_inventory_state',
    ]));
    expect(await remainingIn(scratch.owner, listed)).toBeGreaterThan(0);
  });

  it('converts every listed table, and only those', async () => {
    const logger = makeLogger();
    const o = await run(logger);
    expect(o).toMatchObject({
      status: 'completed', listed: listed.length, converted: expect.any(Number), skipped: 0,
      remainingTables: 0, remainingPolicies: 0, sqlstates: {}, cancelled: false,
    });
    expect(await remainingIn(scratch.owner, listed)).toBe(0);
    const threeArgAfter = (await dependentRelations(scratch.owner, THREE_ARG)).map((r) => r.name);
    expect(threeArgAfter).toEqual([...new Set([...threeArgBefore, ...listed])].sort());
    expect(threeArgAfter).not.toContain('public.agent_logs');
    expect(logger.lines).toEqual([expect.stringMatching(/^\[policy-predicates\] summary \{/)]);
  });

  it('a second run is idempotent and requests no table lock', async () => {
    // A reader on every listed table: any exclusive lock request would be skipped with 55P03.
    const hold = await holdLocks(scratch.url, listed);
    try {
      const t0 = Date.now();
      const o = await run();
      expect(o).toMatchObject({ status: 'completed', converted: 0, skipped: 0, remainingTables: 0, sqlstates: {} });
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      await hold.release();
    }
  });

  it('two concurrent starts: exactly one runs the procedure', async () => {
    await perRowCanary();
    // A reader on devices keeps the first pass busy for its lock waits.
    const hold = await holdLocks(scratch.url, ['public.devices']);
    const la = makeLogger();
    const lb = makeLogger();
    let outcomes: PolicyPredicatePassOutcome[];
    try {
      outcomes = await Promise.all([run(la), run(lb)]);
    } finally {
      await hold.release();
    }
    expect(outcomes.map((o) => o.status).sort()).toEqual(['completed', 'locked_elsewhere']);
    const lines = [...la.lines, ...lb.lines];
    expect(lines.filter((l) => l.startsWith('[policy-predicates] summary '))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('[policy-predicates] locked_elsewhere '))).toHaveLength(1);
    const rows = await scratch.owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      return tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM public.breeze_policy_predicate_ledger WHERE state = 'unsupported_argument'`;
    });
    expect(rows[0]!.n).toBe(0);
    expect(await run()).toMatchObject({ status: 'completed', remainingTables: 0 });
  }, 120_000);

  it('a reader on one listed table: that table is skipped, the rest converted, a later run finishes it', async () => {
    await perRowCanary();
    const logger = makeLogger();
    const hold = await holdLocks(scratch.url, ['public.devices']);
    let o: PolicyPredicatePassOutcome;
    try {
      o = await run(logger);
    } finally {
      await hold.release();
    }
    expect(o).toMatchObject({ status: 'completed', skipped: 1, remainingTables: 1, sqlstates: { '55P03': 1 } });
    expect(logger.lines).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\[policy-predicates\] table \{.*"table":"public.devices".*"sqlstate":"55P03"/),
    ]));
    expect(await remainingIn(scratch.owner, listed.filter((t) => t !== 'public.devices'))).toBe(0);
    expect(await run()).toMatchObject({ status: 'completed', converted: 1, remainingTables: 0, remainingPolicies: 0 });
  }, 120_000);

  it.each([
    ['organizations', 'reader', 'ACCESS SHARE'],
    // A patch scan's upserts hold this mode until they commit.
    ['device_patches', 'writer', 'ROW EXCLUSIVE'],
    // So does each poll result.
    ['snmp_devices', 'writer', 'ROW EXCLUSIVE'],
    ['sites', 'reader', 'ACCESS SHARE'],
    // An open transaction that raised an alert or changed a ticket.
    ['alerts', 'writer', 'ROW EXCLUSIVE'],
    ['tickets', 'writer', 'ROW EXCLUSIVE'],
    ['device_vulnerabilities', 'reader', 'ACCESS SHARE'],
    // An open transaction that stored a script's result or an inventory report.
    ['script_executions', 'writer', 'ROW EXCLUSIVE'],
    ['device_hardware', 'writer', 'ROW EXCLUSIVE'],
    ['remote_sessions', 'reader', 'ACCESS SHARE'],
    // A backup in progress, a device's inventory report and a compliance check.
    ['backup_jobs', 'writer', 'ROW EXCLUSIVE'],
    ['device_software_inventory_state', 'writer', 'ROW EXCLUSIVE'],
    ['automation_policy_compliance', 'writer', 'ROW EXCLUSIVE'],
    ['security_posture_snapshots', 'reader', 'ACCESS SHARE'],
    // The pass leaves a fifth policy on this table alone.
    ['elevation_requests', 'reader', 'ACCESS SHARE'],
  ] as const)('%s held by a %s: it is skipped and logged, a later run converts it', async (name, _who, mode) => {
    const table = `public.${name}`;
    await perRowCanary();
    const logger = makeLogger();
    const hold = await holdLocks(scratch.url, [table], mode);
    let o: PolicyPredicatePassOutcome;
    try {
      o = await run(logger);
      // The other session still holds the table: every policy on it is still in the one-argument form.
      expect(await remainingIn(scratch.owner, [table])).toBe(4);
    } finally {
      await hold.release();
    }
    expect(o).toMatchObject({
      status: 'completed', skipped: 1, remainingTables: 1, remainingPolicies: 4, sqlstates: { '55P03': 1 },
    });
    expect(logger.lines).toEqual(expect.arrayContaining([
      expect.stringMatching(new RegExp(`^\\[policy-predicates\\] table \\{.*"table":"${table}".*"sqlstate":"55P03"`)),
    ]));
    expect(await remainingIn(scratch.owner, listed.filter((t) => t !== table))).toBe(0);
    const ledger = await scratch.owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      return tx<{ state: string; last_sqlstate: string | null }[]>`
        SELECT state, last_sqlstate FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = ${name} ORDER BY policy_name`;
    });
    expect(ledger).toEqual(Array(4).fill({ state: 'lock_skipped', last_sqlstate: '55P03' }));

    expect(await run()).toMatchObject({ status: 'completed', converted: 1, remainingTables: 0, remainingPolicies: 0 });
    expect(await remainingIn(scratch.owner, [table])).toBe(0);
    const after = await scratch.owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      return tx<{ state: string; last_sqlstate: string | null; hashed: boolean }[]>`
        SELECT state, last_sqlstate, installed_hash IS NOT NULL AS hashed FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = ${name} ORDER BY policy_name`;
    });
    expect(after).toEqual(Array(4).fill({ state: 'per_statement', last_sqlstate: null, hashed: true }));
  }, 120_000);

  it.each([
    ['device_patches', 'ROW EXCLUSIVE', 'UPDATE public.device_patches SET status = status WHERE false'],
    ['snmp_devices', 'ROW EXCLUSIVE', 'UPDATE public.snmp_devices SET poll_seq = poll_seq WHERE false'],
    ['sites', 'ACCESS SHARE', 'UPDATE public.sites SET name = name WHERE false'],
    ['alerts', 'ROW EXCLUSIVE', 'UPDATE public.alerts SET title = title WHERE false'],
    ['tickets', 'ROW EXCLUSIVE', 'UPDATE public.tickets SET subject = subject WHERE false'],
    ['device_vulnerabilities', 'ROW EXCLUSIVE', 'UPDATE public.device_vulnerabilities SET status = status WHERE false'],
    ['script_executions', 'ROW EXCLUSIVE', 'UPDATE public.script_executions SET status = status WHERE false'],
    ['device_hardware', 'ROW EXCLUSIVE', 'UPDATE public.device_hardware SET model = model WHERE false'],
    ['remote_sessions', 'ACCESS SHARE', 'UPDATE public.remote_sessions SET status = status WHERE false'],
    ['backup_jobs', 'ROW EXCLUSIVE', 'UPDATE public.backup_jobs SET status = status WHERE false'],
    ['ai_agent_runs', 'ROW EXCLUSIVE', 'UPDATE public.ai_agent_runs SET status = status WHERE false'],
    ['elevation_requests', 'ACCESS SHARE', 'UPDATE public.elevation_requests SET reason = reason WHERE false'],
  ] as const)('a write that queues behind the pass on %s completes while the table is still held', async (name, mode, write) => {
    // Every limit the procedure sets; the last one puts the caller's back.
    const [procedure] = await scratch.owner<{ src: string }[]>`
      SELECT prosrc AS src FROM pg_catalog.pg_proc
       WHERE oid = 'public.breeze_policy_predicates_converge(regclass[],text,interval,integer)'::regprocedure`;
    const limits = [...procedure!.src.matchAll(/set_config\('lock_timeout',\s*([^,]+),/g)].map((m) => m[1]);
    expect(limits.length).toBeGreaterThan(1);
    expect(limits.pop()).toBe('prev_timeout');
    expect([...new Set(limits)]).toEqual([`'${PASS_LOCK_TIMEOUT}'`]);

    await perRowCanary();
    const table = `public.${name}`;
    const hold = await holdLocks(scratch.url, [table], mode);
    const writer = postgres(scratch.url, {
      max: 1, onnotice: () => {}, connection: { statement_timeout: QUEUED_WRITE_TIMEOUT_MS },
    });
    let o: PolicyPredicatePassOutcome;
    try {
      const [limit] = await writer<{ ms: number }[]>`
        SELECT setting::int AS ms FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'`;
      expect(limit!.ms).toBe(QUEUED_WRITE_TIMEOUT_MS);
      const pass = run();
      const queued = await waitFor(async () => {
        const [row] = await scratch.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_catalog.pg_locks
           WHERE relation = ${table}::regclass AND mode = 'AccessExclusiveLock' AND NOT granted`;
        return row!.n > 0;
      }, 30_000);
      expect(queued).toBe(true);
      // The holder keeps its lock until after both have finished. A write that
      // waits longer than its limit fails with 57014.
      await writer.unsafe(write);
      o = await pass;
    } finally {
      await hold.release();
      await writer.end({ timeout: 5 });
    }
    expect(o).toMatchObject({ status: 'completed', skipped: 1, remainingTables: 1, sqlstates: { '55P03': 1 } });
    expect(await run()).toMatchObject({ status: 'completed', converted: 1, remainingTables: 0 });
  }, 120_000);

  it('a reader on every listed table: returns within the budget and converts nothing', async () => {
    await perRowCanary();
    const hold = await holdLocks(scratch.url, listed);
    let o: PolicyPredicatePassOutcome;
    const t0 = Date.now();
    try {
      o = await run();
    } finally {
      await hold.release();
    }
    expect(Date.now() - t0).toBeLessThan(75_000);
    expect(o).toMatchObject({ status: 'completed', converted: 0 });
    if (o.status !== 'completed') throw new Error('unreachable');
    expect(o.skipped).toBeGreaterThan(0);
    expect(o.sqlstates['55P03']).toBe(o.skipped);
    expect(await run()).toMatchObject({ status: 'completed', remainingTables: 0 });
  }, 180_000);

  it('stop() while it waits on held tables: cancels the CALL, keeps committed tables, leaves no backend or lock', async () => {
    await perRowCanary();
    // The table that sorts first stays free, so it is committed before the
    // pass reaches the held tables; holding every other table makes a pass
    // that ignored stop() run for many seconds more.
    const [first, ...held] = listed;
    const hold = await holdLocks(scratch.url, held);
    let outcome: PolicyPredicatePassOutcome;
    const t0 = Date.now();
    try {
      const { handle } = start();
      const waiting = await waitFor(async () => {
        const rows = await scratch.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
           WHERE application_name = ${APP_NAME} AND (wait_event_type = 'Lock' OR wait_event = 'PgSleep')`;
        return rows[0]!.n > 0;
      }, 30_000);
      expect(waiting).toBe(true);
      const s0 = Date.now();
      await handle.stop();
      expect(Date.now() - s0).toBeLessThan(10_000);
      outcome = await handle.done;
    } finally {
      await hold.release();
    }
    // The procedure ends its pass on the cancel and still reports.
    expect(outcome).toMatchObject({ status: 'completed', cancelled: true, converted: 1 });
    expect(Date.now() - t0).toBeLessThan(held.length * 500);
    expect(await waitFor(async () => (await backendsNamed(APP_NAME)).length === 0, 5_000)).toBe(true);
    expect(await advisoryLockFree()).toBe(true);
    expect(await remainingIn(scratch.owner, [first!])).toBe(0);
    expect(await remainingIn(scratch.owner, ['public.devices'])).toBeGreaterThan(0);
    expect(await run()).toMatchObject({ status: 'completed', remainingTables: 0 });
  }, 120_000);

  describe('the terminate step of stop()', () => {
    interface Identity { pid: number; backend_start: string; db: string; app: string }

    // A session that answers the pass's checks like a real one but whose CALL
    // never settles and ignores cancel, so stop() reaches the real terminate
    // step, aimed at the backend identity this session reports.
    function stuckConnection(reported: Identity) {
      return () => {
        let fail: (e: unknown) => void = () => {};
        return {
          query: async (text: string) => {
            if (text.includes('transaction_isolation')) {
              return [{
                ro: 'off', iso: 'read committed', statement_timeout: '0', client_min_messages: 'notice', marker: 'on', ...reported,
              }] as never;
            }
            if (text.includes('pg_try_advisory_lock')) return [{ locked: true }] as never;
            if (text.includes('pg_locks')) return [{ pid: reported.pid, holds: true }] as never;
            if (text.includes('to_regprocedure')) return [{ converge: true, list: true, remaining: true }] as never;
            if (text.includes('cardinality')) return [{ n: 1 }] as never;
            return [] as never;
          },
          call: () => ({ result: new Promise<void>((_r, reject) => { fail = reject; }), cancel: () => {} }),
          end: async () => { fail(new Error('ended')); },
        };
      };
    }

    async function sleeper(applicationName: string) {
      const c = postgres(scratch.url, { max: 1, onnotice: () => {}, connection: { application_name: applicationName } });
      const [row] = await c<Identity[]>`
        SELECT pid, datname AS db, application_name AS app,
               (EXTRACT(epoch FROM backend_start) * 1000000)::bigint::text AS backend_start
          FROM pg_stat_activity WHERE pid = pg_backend_pid()`;
      const identity = { ...row! };
      const sleeping = c`SELECT pg_sleep(60)`.catch(() => {});
      await waitFor(async () => {
        const rows = await scratch.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${identity.pid} AND wait_event = 'PgSleep'`;
        return rows[0]!.n === 1;
      }, 5_000);
      return {
        identity,
        async alive() {
          const rows = await scratch.owner<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${identity.pid}`;
          return rows[0]!.n === 1;
        },
        async close() {
          await scratch.owner`SELECT pg_terminate_backend(${identity.pid})`;
          await sleeping;
          await c.end({ timeout: 1 }).catch(() => {});
        },
      };
    }

    async function stopStuckPass(reported: Identity) {
      const h = startPolicyPredicatePass({
        role: 'all', config: { enabled: true, autoMigrate: true, databaseUrl: scratch.url },
        logger: makeLogger(), report: () => {}, stopWaitMs: 50, connect: stuckConnection(reported),
      });
      await new Promise((r) => setTimeout(r, 100));
      await h.stop();
      expect((await h.done).status).toBe('failed');
    }

    it('terminates the pass backend it recorded, whatever its application name', async () => {
      // A DATABASE_URL ending in ?application_name=breeze names the pass backend "breeze".
      const s = await sleeper('breeze');
      try {
        await stopStuckPass(s.identity);
        expect(await waitFor(async () => !(await s.alive()), 5_000)).toBe(true);
      } finally {
        await s.close().catch(() => {});
      }
    });

    it('never terminates a bystander with the same application name', async () => {
      const pass = await sleeper(APP_NAME);
      const bystander = await sleeper(APP_NAME);
      try {
        await stopStuckPass(pass.identity);
        expect(await waitFor(async () => !(await pass.alive()), 5_000)).toBe(true);
        expect(await bystander.alive()).toBe(true);
      } finally {
        await pass.close().catch(() => {});
        await bystander.close();
      }
    });

    it('never terminates a backend that only shares the recorded pid', async () => {
      // The recorded backend is gone and its pid was reused: same pid and database, another start time.
      const s = await sleeper(APP_NAME);
      try {
        await stopStuckPass({ ...s.identity, backend_start: String(BigInt(s.identity.backend_start) - 1n) });
        expect(await s.alive()).toBe(true);
      } finally {
        await s.close();
      }
    });
  });

  describe('session settings sent at connect', () => {
    function withQuery(params: Record<string, string>): string {
      const u = new URL(scratch.url);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return u.toString();
    }

    it('a DATABASE_URL that names the application: the pass still runs', async () => {
      await perRowCanary();
      const o = await startPolicyPredicatePass({
        role: 'all', config: { enabled: true, autoMigrate: true, databaseUrl: withQuery({ application_name: 'breeze' }) },
        logger: makeLogger(),
      }).done;
      expect(o).toMatchObject({ status: 'completed', remainingTables: 0, remainingPolicies: 0 });
    });

    it('a DATABASE_URL that overrides statement_timeout: skipped before the lock, nothing converted', async () => {
      await perRowCanary();
      const before = await remainingIn(scratch.owner, listed);
      const logger = makeLogger();
      const o = await startPolicyPredicatePass({
        role: 'all', config: { enabled: true, autoMigrate: true, databaseUrl: withQuery({ statement_timeout: '5000' }) },
        logger, report: () => { throw new Error('not a failure'); },
      }).done;
      expect(o).toEqual({ status: 'not_session_affine' });
      expect(logger.lines).toEqual([
        expect.stringMatching(/^\[policy-predicates\] not_session_affine \{.*"statement_timeout":"5s"/),
      ]);
      expect(await remainingIn(scratch.owner, listed)).toBe(before);
      expect(await advisoryLockFree()).toBe(true);
      expect(await run()).toMatchObject({ status: 'completed', remainingTables: 0 });
    });
  });

  it('a pass backend terminated inside a statement: the pass fails there and opens no new session', async () => {
    await perRowCanary();
    const before = await remainingIn(scratch.owner, listed);
    const MARKER = 'ppx-sleep-marker';
    // While a marker session is open, the list read sleeps, so the test can
    // terminate the pass backend in the middle of it (FATAL, then the socket closes).
    await scratch.owner.unsafe(`
      ALTER FUNCTION public.breeze_policy_predicate_canary_tables() RENAME TO ppx_canary_tables_inner;
      CREATE FUNCTION public.breeze_policy_predicate_canary_tables() RETURNS regclass[] LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity WHERE application_name = '${MARKER}') THEN
          PERFORM pg_catalog.pg_sleep(30);
        END IF;
        RETURN public.ppx_canary_tables_inner();
      END $$;`);
    const marker = postgres(scratch.url, { max: 1, onnotice: () => {}, connection: { application_name: MARKER } });
    // One connection does every read in the window, so no other session opens
    // while the count runs; scratch.owner's pool could open one on demand.
    const probe = postgres(scratch.url, { max: 1, onnotice: () => {} });
    // Sessions opened to this database, as the cumulative statistics count them.
    const sessions = async () => {
      const [row] = await probe<{ n: string }[]>`
        SELECT sessions::text AS n FROM pg_catalog.pg_stat_database WHERE datname = current_database()`;
      return Number(row!.n);
    };
    try {
      // Each backend counts its own session in pending statistics; make the
      // marker and the probe flush theirs before the baseline is read.
      for (const c of [marker, probe]) {
        await c`SELECT pg_catalog.pg_stat_force_next_flush()`;
        await c`SELECT 1`;
      }
      const sessionsBefore = await sessions();
      const logger = makeLogger();
      const { handle } = start(logger);
      let pid = 0;
      expect(await waitFor(async () => {
        const rows = await probe<{ pid: number }[]>`
          SELECT pid FROM pg_catalog.pg_stat_activity WHERE application_name = ${APP_NAME} AND wait_event = 'PgSleep'`;
        pid = rows[0]?.pid ?? 0;
        return pid > 0;
      }, 30_000)).toBe(true);
      await probe`SELECT pg_terminate_backend(${pid})`;
      await marker.end({ timeout: 1 });
      const o = await handle.done;
      // postgres.js rejects the statement when the socket closes after the
      // FATAL, so the outcome carries the driver's code, not the server's 57P01.
      expect(o).toMatchObject({ status: 'failed', stage: 'list', sqlstate: null, message: expect.stringMatching(/CONNECTION_CLOSED/) });
      expect(logger.lines).toEqual([expect.stringMatching(/^\[policy-predicates\] failed \{"stage":"list"/)]);
      // The driver opened no second session (it reconnects silently for a
      // statement sent after a close). Exited backends flush their statistics
      // at exit; give them time.
      expect(await waitFor(async () => {
        const rows = await probe<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE application_name = ${APP_NAME}`;
        return rows[0]!.n === 0;
      }, 5_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 1_500));
      expect(await sessions()).toBe(sessionsBefore + 1);
      // No CALL ran on any session.
      expect(await remainingIn(scratch.owner, listed)).toBe(before);
    } finally {
      await marker.end({ timeout: 1 }).catch(() => {});
      await probe.end({ timeout: 1 }).catch(() => {});
      await scratch.owner.unsafe(`
        DROP FUNCTION IF EXISTS public.breeze_policy_predicate_canary_tables();
        ALTER FUNCTION public.ppx_canary_tables_inner() RENAME TO breeze_policy_predicate_canary_tables;`);
    }
    expect(await advisoryLockFree()).toBe(true);
    expect(await run()).toMatchObject({ status: 'completed', remainingTables: 0 });
  }, 120_000);

  it('a partition attached with one-argument policies between runs is converted by the next run', async () => {
    const name = 'metric_rollups_pppass_fixture';
    await scratch.owner.unsafe(`
      CREATE TABLE public.${name} PARTITION OF public.metric_rollups
        FOR VALUES FROM ('2091-01-01') TO ('2091-02-01');
      ALTER TABLE public.${name} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.${name} FORCE ROW LEVEL SECURITY;
      CREATE POLICY breeze_org_isolation_select ON public.${name} FOR SELECT USING (public.breeze_has_org_access(org_id));
      CREATE POLICY breeze_org_isolation_insert ON public.${name} FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
      CREATE POLICY breeze_org_isolation_update ON public.${name} FOR UPDATE USING (public.breeze_has_org_access(org_id)) WITH CHECK (public.breeze_has_org_access(org_id));
      CREATE POLICY breeze_org_isolation_delete ON public.${name} FOR DELETE USING (public.breeze_has_org_access(org_id));
    `);
    try {
      expect(await canary(scratch.owner)).toContain(`public.${name}`);
      expect(await remainingIn(scratch.owner, [`public.${name}`])).toBe(4);
      expect(await run()).toMatchObject({ status: 'completed', converted: 1, remainingTables: 0, remainingPolicies: 0 });
      expect(await remainingIn(scratch.owner, [`public.${name}`])).toBe(0);
    } finally {
      await scratch.owner.unsafe(`DROP TABLE IF EXISTS public.${name}`);
    }
  });

  it('routines missing: one warn line, no CALL', async () => {
    await scratch.owner.unsafe(
      'ALTER FUNCTION public.breeze_policy_predicate_canary_tables() RENAME TO ppx_canary_tables_renamed');
    const logger = makeLogger();
    try {
      expect(await run(logger)).toEqual({
        status: 'routines_missing', missing: ['public.breeze_policy_predicate_canary_tables()'],
      });
    } finally {
      await scratch.owner.unsafe(
        'ALTER FUNCTION public.ppx_canary_tables_renamed() RENAME TO breeze_policy_predicate_canary_tables');
    }
    expect(logger.lines).toEqual([expect.stringMatching(/^\[policy-predicates\] routines_missing \{/)]);
  });

  it('a database whose default isolation is not read committed: skipped', async () => {
    await withDatabaseSetting('default_transaction_isolation', "'serializable'", async () => {
      expect(await run()).toEqual({ status: 'not_read_committed', isolation: 'serializable' });
    });
  });

  it('a read-only database: skipped before the lock', async () => {
    await withDatabaseSetting('default_transaction_read_only', 'on', async () => {
      expect(await run()).toEqual({ status: 'read_only' });
    });
  });
});
