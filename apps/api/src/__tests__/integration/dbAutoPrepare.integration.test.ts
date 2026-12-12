/**
 * #13913 — bounded automatic statement preparation, on real Postgres.
 *
 * Every test imports a FRESH `db` module (as dbPoolRecovery does) with
 * DB_POOL_MAX=1, so all of its statements run on ONE backend, pointed through
 * the wire proxy, which logs every Parse/Bind the client sends. "Prepared"
 * below therefore means what the backend saw: an execution that sent no Parse
 * reused a server-prepared statement.
 *
 * DB_AUTO_PREPARE_MIN_HITS is set low (3, or 1 where noted) so a test reaches
 * admission quickly; the rule itself is unit-tested in db/autoPrepare.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { eq, gt, sql } from 'drizzle-orm';
import { startPgWireProxy, type PgWireProxy } from './helpers/pgWireProxy';
import { createDevice, createOrganization, createPartner, createSite, deviceAgentId } from './db-utils';
import { devices, sites } from '../../db/schema';
import { isRecoverablePostgresConnectionTeardown } from '../../services/rejectionSuppressions';

type DbModule = typeof import('../../db');
type AutoPrepareModule = typeof import('../../db/autoPrepare');

const APP_URL = process.env.DATABASE_URL_APP;
const OWNER_URL = process.env.DATABASE_URL;
const describeIf = APP_URL && OWNER_URL ? describe : describe.skip;
const ORIGINAL_ENV = { ...process.env };

let owner: Sql;
let proxy: PgWireProxy | null = null;
let current: { db: DbModule; autoPrepare: AutoPrepareModule } | null = null;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function loadFreshDb(env: Record<string, string>): Promise<{ db: DbModule; autoPrepare: AutoPrepareModule }> {
  const target = new URL(APP_URL!);
  proxy = await startPgWireProxy(
    { host: target.hostname, port: Number(target.port || 5432) },
    { recordFrontend: true },
  );
  vi.resetModules();
  Object.assign(process.env, { DATABASE_URL_APP: proxy.urlFor(APP_URL!), DB_POOL_MAX: '1', ...env });
  const db = (await import('../../db')) as DbModule;
  const autoPrepare = (await import('../../db/autoPrepare')) as AutoPrepareModule;
  current = { db, autoPrepare };
  return current;
}

/** Load a fresh module with the flag on and counting started (as after boot). */
async function loadOn(minHits = 3, extra: Record<string, string> = {}) {
  const loaded = await loadFreshDb({ DB_AUTO_PREPARE: 'on', DB_AUTO_PREPARE_MIN_HITS: String(minHits), ...extra });
  loaded.autoPrepare.startAutoPrepareCounting(() => undefined);
  return loaded;
}

/** Parse messages the client sent for `text` since log index `from`. */
function parsesSince(from: number, match: (query: string) => boolean) {
  return proxy!.frontendLog.slice(from).filter((m) => m.type === 'P' && m.query !== null && match(m.query));
}

/**
 * Runs `exec` `times` times and returns, per execution, how many Parse
 * messages for statements matching `match` it sent.
 */
async function parsesPerExecution(times: number, match: (q: string) => boolean, exec: (i: number) => Promise<unknown>) {
  const out: number[] = [];
  for (let i = 0; i < times; i += 1) {
    const from = proxy!.frontendLog.length;
    await exec(i);
    out.push(parsesSince(from, match).length);
  }
  return out;
}

const has = (needle: string) => (q: string) => q.includes(needle);

/** Server-side prepared statements on the pinned backend, grouped by text. */
async function preparedOnBackend(db: DbModule, needle: string): Promise<Array<{ statement: string; types: string; n: number }>> {
  // Zero parameters: sent over the simple protocol, so it never prepares itself.
  const rows = (await db.db.execute(sql.raw(`
    select statement, parameter_types::text as types, count(*)::int as n
      from pg_prepared_statements
     where statement like '%${needle}%' and statement not like '%pg_prepared_statements%'
     group by 1, 2 order by 2`))) as unknown as Array<{ statement: string; types: string; n: number }>;
  return [...rows];
}

let savedUncaughtListeners: NodeJS.UncaughtExceptionListener[] = [];

describeIf('automatic statement preparation (#13913)', () => {
  beforeAll(() => {
    // Same production-parity filter as dbPoolRecovery (#1105): closing a fresh
    // pool can race postgres.js's teardown write.
    savedUncaughtListeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (err, origin) => {
      if (isRecoverablePostgresConnectionTeardown(err)) return;
      for (const listener of savedUncaughtListeners) listener(err, origin);
    });
    owner = postgres(OWNER_URL!, { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await owner.end({ timeout: 1 });
    process.removeAllListeners('uncaughtException');
    for (const listener of savedUncaughtListeners) process.on('uncaughtException', listener);
  });
  afterEach(async () => {
    if (current) {
      await Promise.race([current.db.closeDb(), sleep(3_000)]);
      current.autoPrepare.stopAutoPrepareLog();
      current = null;
    }
    await proxy?.close();
    proxy = null;
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  let orgA: string;
  let orgB: string;
  let siteA: string;
  let siteB: string;
  let deviceA: string;
  let deviceB: string;
  beforeEach(async () => {
    const partner = await createPartner();
    orgA = (await createOrganization({ partnerId: partner!.id })).id;
    orgB = (await createOrganization({ partnerId: partner!.id })).id;
    siteA = (await createSite({ orgId: orgA })).id;
    siteB = (await createSite({ orgId: orgB })).id;
    deviceA = (await createDevice({ orgId: orgA, siteId: siteA })).id;
    deviceB = (await createDevice({ orgId: orgB, siteId: siteB })).id;
  });

  describe('Parse on executions 1..N, none after admission', () => {
    // MIN_HITS=3: executions 1 and 2 send an unnamed Parse, execution 3 is
    // admitted and sends the named Parse, 4..6 send none.
    const EXPECTED = [1, 1, 1, 0, 0, 0];

    it('builder select, insert, update and db.execute (system context transactions)', async () => {
      const { db } = await loadOn(3);
      const ctx = (fn: () => Promise<unknown>) => db.withSystemDbAccessContext(fn);

      const select = await parsesPerExecution(6, has('from "devices" where "devices"."org_id"'), () =>
        ctx(() => db.db.select({ id: devices.id, hostname: devices.hostname }).from(devices).where(eq(devices.orgId, orgA))),
      );
      const insert = await parsesPerExecution(6, has('insert into "sites"'), (i) =>
        ctx(() => db.db.insert(sites).values({ orgId: orgA, name: `autoprep-${i}`, timezone: 'UTC' })),
      );
      const update = await parsesPerExecution(6, has('update "sites" set "name"'), (i) =>
        ctx(() => db.db.update(sites).set({ name: `renamed-${i}` }).where(eq(sites.id, siteA))),
      );
      const execute = await parsesPerExecution(6, has('autoprep_exec'), (i) =>
        ctx(() => db.db.execute(sql`select ${i}::int as autoprep_exec`)),
      );

      expect({ select, insert, update, execute }).toEqual({
        select: EXPECTED,
        insert: EXPECTED,
        update: EXPECTED,
        execute: EXPECTED,
      });
    });

    it('inside withDbTransaction savepoints, and after a savepoint rollback', async () => {
      const { db } = await loadOn(3);
      const inSavepoint = await parsesPerExecution(6, has('autoprep_sp'), (i) =>
        db.withSystemDbAccessContext(() => db.withDbTransaction(() => db.db.execute(sql`select ${i}::int as autoprep_sp`))),
      );
      expect(inSavepoint).toEqual(EXPECTED);

      // Admission (execution 3) happens inside a savepoint that rolls back.
      const rolledBack = await parsesPerExecution(6, has('autoprep_rb'), async (i) => {
        await db.withSystemDbAccessContext(async () => {
          await db
            .withDbTransaction(async () => {
              await db.db.execute(sql`select ${i}::int as autoprep_rb`);
              throw new Error('roll the savepoint back');
            })
            .catch(() => undefined);
          // The outer transaction is still usable after the rollback.
          await db.db.execute(sql`select 1`);
        });
      });
      expect(rolledBack).toEqual(EXPECTED);
      // The statement prepared inside the rolled-back savepoint is still
      // there, and still answers, in a new transaction.
      const rows = (await db.withSystemDbAccessContext(() => db.db.execute(sql`select ${41}::int + 1 as autoprep_rb`))) as unknown as Array<{ autoprep_rb: number }>;
      expect(Number([...rows][0]!.autoprep_rb)).toBe(42);
      expect((await preparedOnBackend(db, 'autoprep_rb')).length).toBe(1);
    });
  });

  it('an explicitly named prepare is unchanged and never counted', async () => {
    const { db, autoPrepare } = await loadOn(3);
    const offered = () => autoPrepare.getProcessAutoPrepareAdmission()!.snapshot().executionsTotal;
    // Baseline: what four empty system transactions offer the callback (their prologues).
    let before = offered();
    for (let i = 0; i < 4; i += 1) await db.withSystemDbAccessContext(async () => undefined);
    const prologueOnly = offered() - before;

    before = offered();
    const named = await parsesPerExecution(4, has('autoprep_named'), (i) =>
      db.withSystemDbAccessContext(() =>
        db.db.select({ x: sql<number>`${i}::int`.as('autoprep_named') }).from(sites).limit(1).prepare('autoprep_named').execute(),
      ),
    );
    // Parsed once (prepared from the first execution, as without the flag).
    expect(named).toEqual([1, 0, 0, 0]);
    // The named query itself was never offered to the admission callback.
    expect(offered() - before).toBe(prologueOnly);
  });

  it('an opted-out statement never prepares', async () => {
    const { db, autoPrepare } = await loadOn(1);
    const optedOut = await parsesPerExecution(6, has('autoprep_optout'), (i) =>
      db.withSystemDbAccessContext(() => autoPrepare.neverAutoPrepare(db.db.execute(sql`select ${i}::int as autoprep_optout`))),
    );
    expect(optedOut).toEqual([1, 1, 1, 1, 1, 1]);
    expect(proxy!.frontendLog.filter((m) => m.type === 'P' && m.query?.includes('autoprep_optout') && m.statementName !== '')).toEqual([]);
  });

  it('the opted-out call sites never prepare: command claim scan, revalidation read, event feed', async () => {
    // MIN_HITS=1: anything NOT opted out is named from its first execution.
    const { db } = await loadOn(1);
    const { claimPendingCommandsForDevice } = await import('../../services/commandDispatch');
    const { queryDeviceEventFeed } = await import('../../services/deviceEventFeed');
    const agentId = await deviceAgentId(deviceA);
    const from = proxy!.frontendLog.length;
    for (let i = 0; i < 6; i += 1) {
      await db.withSystemDbAccessContext(() =>
        claimPendingCommandsForDevice({ deviceId: deviceA, agentId, installIncarnation: 1 }, 10, 'agent'),
      );
      await db.withSystemDbAccessContext(() =>
        queryDeviceEventFeed(
          { id: deviceA, orgId: orgA },
          { page: 1, limit: 10, actions: ['device.'], includeAutomated: true, withTotal: true },
        ),
      );
    }
    const parses = proxy!.frontendLog.slice(from).filter((m) => m.type === 'P' && m.query !== null);
    const pendingScans = parses.filter(
      (m) => /^select /.test(m.query!) && m.query!.includes('from "device_commands"') && m.query!.includes('"device_commands"."status" = $'),
    );
    const feedReads = parses.filter(
      (m) => /^select /.test(m.query!) && m.query!.includes('from "audit_logs"') && m.query!.includes('LIKE $'),
    );
    // Positive anchors: the revalidation read and the claim scan ran every
    // time (2 x 6), and the feed's arms ran every time.
    expect(pendingScans.length).toBeGreaterThanOrEqual(12);
    expect(feedReads.length).toBeGreaterThanOrEqual(12);
    expect(pendingScans.filter((m) => m.statementName !== '').map((m) => m.query)).toEqual([]);
    expect(feedReads.filter((m) => m.statementName !== '').map((m) => m.query)).toEqual([]);
    // Control: the same transactions DID prepare their other statements.
    expect(parses.some((m) => m.statementName !== '' && m.query!.startsWith("select set_config('breeze."))).toBe(true);
  });

  it('with the flag off nothing is prepared', async () => {
    const { db, autoPrepare } = await loadFreshDb({ DB_AUTO_PREPARE_MIN_HITS: '1' });
    autoPrepare.startAutoPrepareCounting(() => undefined); // a no-op when off
    const off = await parsesPerExecution(6, has('autoprep_off'), (i) =>
      db.withSystemDbAccessContext(() => db.db.execute(sql`select ${i}::int as autoprep_off`)),
    );
    expect(off).toEqual([1, 1, 1, 1, 1, 1]);
    // No drizzle statement (prologue or query) was ever sent as a named
    // statement. postgres.js still prepares its own internals (its array-type
    // lookup, `commit`), exactly as it does without this change.
    const named = proxy!.frontendLog.filter((m) => m.type === 'P' && m.statementName !== '').map((m) => m.query ?? '');
    expect(named.filter((q) => q.includes('autoprep') || q.includes('set_config'))).toEqual([]);
    expect(named.every((q) => q === 'commit' || q.includes('pg_catalog.pg_type'))).toBe(true);
    expect(autoPrepare.getProcessAutoPrepareAdmission()!.callback).toBeUndefined();
  });

  it('tenancy: org, system and read-only contexts alternate over the same generic plans on one backend', async () => {
    const { db } = await loadOn(2);
    // Session-level on the one pooled backend: every admitted statement runs
    // its GENERIC plan, the case where a plan could carry one tenant's GUCs.
    await db.db.execute(sql`set plan_cache_mode = force_generic_plan`);
    const epoch = new Date(0);
    const deviceRows = () => db.db.select({ id: devices.id }).from(devices).where(gt(devices.createdAt, epoch));
    const siteRows = () => db.db.select({ id: sites.id }).from(sites).where(gt(sites.createdAt, epoch));
    const read = async () => ({
      devices: (await deviceRows()).map((r) => r.id).sort(),
      sites: (await siteRows()).map((r) => r.id).sort(),
      planCacheMode: [...((await db.db.execute(sql`show plan_cache_mode`)) as unknown as Array<{ plan_cache_mode: string }>)][0]!.plan_cache_mode,
    });
    const org = (orgId: string) =>
      db.withDbAccessContext(
        { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: null, userId: null, currentPartnerId: null },
        read,
      );
    const sorted = (...ids: string[]) => [...ids].sort();
    const expectations = {
      a: { devices: [deviceA], sites: [siteA] },
      b: { devices: [deviceB], sites: [siteB] },
      system: { devices: sorted(deviceA, deviceB), sites: sorted(siteA, siteB) },
      readOnlyB: { devices: [deviceB], sites: [siteB] },
    };

    const from = proxy!.frontendLog.length;
    for (let round = 0; round < 12; round += 1) {
      const got = {
        a: await org(orgA),
        system: await db.withSystemDbAccessContext(read),
        b: await org(orgB),
        readOnlyB: await db.withArchivedOrgReadContext([orgB], read),
      };
      for (const [name, want] of Object.entries(expectations)) {
        const row = got[name as keyof typeof got];
        expect({ round, name, devices: row.devices, sites: row.sites }).toEqual({ round, name, ...want });
        expect(row.planCacheMode).toBe('force_generic_plan');
      }
    }
    // Both reads ran prepared after the first two executions: one named Parse each.
    for (const needle of ['from "devices"', 'from "sites"']) {
      const named = parsesSince(from, has(needle)).filter((m) => m.statementName !== '');
      expect(named.length, needle).toBe(1);
    }
  });

  it('type variants of one text stay bounded per connection', async () => {
    const { db } = await loadOn(1);
    // postgres.js infers a parameter type per value: boolean, bigint, bytea,
    // and unknown for everything else (string, number, null), which the server
    // resolves to text here. A Date is not usable: drizzle installs a
    // pass-through serializer for timestamptz.
    const variants: unknown[] = [true, 'text', null, 123n, 7, false, 'x', Buffer.from('b')];
    for (let round = 0; round < 10; round += 1) {
      for (const value of variants) {
        await db.withSystemDbAccessContext(() => db.db.execute(sql`select ${value}::text as autoprep_types`));
      }
    }
    const statements = await preparedOnBackend(db, 'autoprep_types');
    console.info('[#13913] type variants, pg_prepared_statements on the backend:', JSON.stringify(statements));
    // Exactly one statement per distinct inferred type signature, not one per execution.
    expect(statements.map((st) => [st.types, st.n])).toEqual([
      ['{bigint}', 1],
      ['{boolean}', 1],
      ['{bytea}', 1],
      ['{text}', 1],
    ]);
  });

  it('concurrent first executions of one admitted text', async () => {
    const { db } = await loadOn(1);
    const N = 12;
    await Promise.all(
      Array.from({ length: N }, (_, i) => db.db.execute(sql`select ${i}::int as autoprep_concurrent`)),
    );
    const statements = await preparedOnBackend(db, 'autoprep_concurrent');
    console.info('[#13913] concurrent first parse, pg_prepared_statements on the backend:', JSON.stringify(statements));
    expect(statements).toEqual([expect.objectContaining({ n: 1 })]);
  });

  describe('DDL against a warm prepared statement', () => {
    beforeEach(async () => {
      await owner.unsafe(`
        drop schema if exists autoprep_ddl cascade;
        create schema autoprep_ddl;
        create table autoprep_ddl.t (id int primary key, v int not null);
        insert into autoprep_ddl.t values (1, 10), (2, 20);
        grant usage on schema autoprep_ddl to breeze_app;
        grant select on autoprep_ddl.t to breeze_app;`);
    });
    afterEach(async () => {
      await owner.unsafe('drop schema if exists autoprep_ddl cascade');
    });

    const readV = (db: DbModule) =>
      db.withSystemDbAccessContext(async () => {
        const rows = (await db.db.execute(sql`select id, v from autoprep_ddl.t where id > ${0} order by id`)) as unknown as Array<{ v: number | string }>;
        return [...rows].map((r) => Number(r.v));
      });

    it('a column type change fails the next transaction once with 0A000, then recovers', async () => {
      const { db } = await loadOn(2);
      for (let i = 0; i < 4; i += 1) expect(await readV(db)).toEqual([10, 20]);
      expect((await preparedOnBackend(db, 'autoprep_ddl.t')).length).toBe(1);
      const [{ pid }] = [...((await db.db.execute(sql`select pg_backend_pid() as pid`)) as unknown as Array<{ pid: number }>)];

      await owner.unsafe('alter table autoprep_ddl.t alter column v type bigint');

      // drizzle wraps the driver error (DrizzleQueryError); the Postgres error is its cause.
      const failure = await readV(db).then(
        () => null,
        (error: unknown) => ((error as { cause?: unknown }).cause ?? error) as { code?: string; message?: string },
      );
      expect(failure?.code).toBe('0A000');
      expect(failure?.message).toMatch(/cached plan must not change result type/);
      // Rolled back cleanly: the backend is idle, not in an aborted transaction.
      const [state] = await owner<Array<{ state: string; xact_start: Date | null }>>`
        select state, xact_start from pg_stat_activity where pid = ${pid}`;
      expect(state).toMatchObject({ state: 'idle', xact_start: null });
      // The next transaction on the same backend re-prepares and succeeds.
      expect(await readV(db)).toEqual([10, 20]);
      expect(await readV(db)).toEqual([10, 20]);
      const [{ pid: after }] = [...((await db.db.execute(sql`select pg_backend_pid() as pid`)) as unknown as Array<{ pid: number }>)];
      expect(after).toBe(pid);
    });

    it('adding a column does not fail an explicit projection', async () => {
      const { db } = await loadOn(2);
      for (let i = 0; i < 4; i += 1) expect(await readV(db)).toEqual([10, 20]);
      await owner.unsafe('alter table autoprep_ddl.t add column w int');
      expect(await readV(db)).toEqual([10, 20]);
      expect(await readV(db)).toEqual([10, 20]);
    });
  });
});
