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
    expect(listed).toEqual(expect.arrayContaining(['public.devices', 'public.metric_rollups']));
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
    expect(threeArgAfter).not.toContain('public.tickets');
    expect(threeArgAfter).not.toContain('public.alerts');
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

  it('stop() while it waits on a held table: settles, keeps committed tables, leaves no backend or lock', async () => {
    await perRowCanary();
    const hold = await holdLocks(scratch.url, ['public.devices']);
    try {
      const { handle } = start();
      const waiting = await waitFor(async () => {
        const rows = await scratch.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
           WHERE application_name = ${APP_NAME} AND (wait_event_type = 'Lock' OR wait_event = 'PgSleep')`;
        return rows[0]!.n > 0;
      }, 30_000);
      expect(waiting).toBe(true);
      const t0 = Date.now();
      await handle.stop();
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(['completed', 'failed']).toContain((await handle.done).status);
      expect(await waitFor(async () => (await backendsNamed(APP_NAME)).length === 0, 5_000)).toBe(true);
      expect(await advisoryLockFree()).toBe(true);
      // Tables ordered before devices were committed before the stop.
      expect(await remainingIn(scratch.owner, ['public.audit_logs'])).toBe(0);
    } finally {
      await hold.release();
    }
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
