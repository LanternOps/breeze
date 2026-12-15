/**
 * #8840 PR-A — pool lanes and the interactive reserve against real Postgres.
 *
 * The field shape (a large single-host deployment): agents saturate the API's
 * request pool, and console login answers "Server busy; retry later" because it
 * queued FIFO behind agent traffic for the same permits. Here agent-lane
 * contexts hold the whole shared capacity with `pg_sleep`, and a login request
 * and an authenticated console request must each get a permit without waiting
 * for an agent release. With DB_POOL_INTERACTIVE_RESERVE=0 the gate must behave
 * as before lanes: grant order = arrival order.
 *
 * Like dbPoolRecovery.integration.test.ts, each test imports a FRESH `db`
 * module (own pool, own DB_POOL_MAX) with `vi.resetModules()`, and the lane
 * modules are imported after it so they share that module graph's
 * AsyncLocalStorage instance.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { isRecoverablePostgresConnectionTeardown } from '../../services/rejectionSuppressions';
import { interactiveReserveFor } from '../../db/poolAdmission';
import { createDevice, setupTestEnvironment } from './db-utils';

type DbModule = typeof import('../../db');
type LaneModule = typeof import('../../db/poolLane');
type LaneMiddlewareModule = typeof import('../../middleware/poolLane');

const APP_URL = process.env.DATABASE_URL_APP;
const describeIf = APP_URL ? describe : describe.skip;
const ORIGINAL_ENV = { ...process.env };
const ORG = '5b0f3c1e-8d2a-4f6b-9c3e-1a2b3c4d5e6f';
const REQUEST_POOL_APPLICATION_NAME = 'breeze-api';

const ORG_CONTEXT = {
  scope: 'organization' as const,
  orgId: ORG,
  accessibleOrgIds: [ORG],
  accessiblePartnerIds: null,
  userId: null,
  currentPartnerId: null,
};

let admin: Sql;
let current: DbModule | null = null;
let freshPoolStartedAt: Date = new Date(0);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${what}`);
    await sleep(20);
  }
}

async function loadFresh(env: Record<string, string>): Promise<{
  db: DbModule;
  lanes: LaneModule;
  middleware: LaneMiddlewareModule;
}> {
  const [clock] = await admin<Array<{ now: Date }>>`select clock_timestamp() as now`;
  freshPoolStartedAt = clock!.now;
  vi.resetModules();
  Object.assign(process.env, env);
  const db = await import('../../db');
  current = db;
  return {
    db,
    lanes: await import('../../db/poolLane'),
    middleware: await import('../../middleware/poolLane'),
  };
}

async function freshRequestPoolBackends(): Promise<number> {
  const [row] = await admin<Array<{ n: number }>>`
    select count(*)::int as n
      from pg_stat_activity
     where datname = current_database()
       and application_name = ${REQUEST_POOL_APPLICATION_NAME}
       and backend_start >= ${freshPoolStartedAt}`;
  return row!.n;
}

/**
 * Records the order the GATE grants permits in, by lane (login = pre-auth
 * interactive). Read at grant, not when the context callback starts: BEGIN and
 * the RLS prologue run on separate connections and can finish in any order.
 */
function recordGrants(db: DbModule): string[] {
  const gate = db.getRequestPoolAdmission()!;
  const acquire = gate.acquire.bind(gate);
  const grants: string[] = [];
  vi.spyOn(gate, 'acquire').mockImplementation((label, options) =>
    acquire(label, options).then((slot) => {
      grants.push(options?.unauthenticated ? 'login' : ({ interactive: 'console', agent: 'agent', background: 'background' } as const)[slot.lane]);
      return slot;
    }));
  return grants;
}

/** The console surface as the real middlewares build it: login is pre-auth, the rest authenticated. */
function consoleApp(db: DbModule, middleware: LaneMiddlewareModule): Hono {
  const app = new Hono();
  app.use('*', middleware.publicAuthPoolLane());
  // What every interactive auth middleware does (POOL_LANE_BY_AUTH_MIDDLEWARE).
  app.use('/api/v1/devices', (c, next) => middleware.withPoolLane(c, 'interactive', () => next()));
  app.post('/api/v1/auth/login', async (c) => {
    await db.withSystemDbAccessContext(() => db.db.execute(sql`select 1`));
    return c.json({ ok: true });
  });
  app.get('/api/v1/devices', async (c) => {
    await db.withDbAccessContext(ORG_CONTEXT, () => db.db.execute(sql`select 1`));
    return c.json({ ok: true });
  });
  return app;
}

let savedUncaughtListeners: NodeJS.UncaughtExceptionListener[] = [];
function installTeardownWriteRaceFilter(): void {
  savedUncaughtListeners = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', (err, origin) => {
    if (isRecoverablePostgresConnectionTeardown(err)) return;
    for (const listener of savedUncaughtListeners) listener(err, origin);
  });
}
function removeTeardownWriteRaceFilter(): void {
  process.removeAllListeners('uncaughtException');
  for (const listener of savedUncaughtListeners) process.on('uncaughtException', listener);
  savedUncaughtListeners = [];
}

describeIf('db pool lanes (#8840)', () => {
  beforeAll(() => {
    installTeardownWriteRaceFilter();
    admin = postgres(APP_URL!, { max: 1 });
  });
  afterAll(async () => {
    await admin.end({ timeout: 1 });
    removeTeardownWriteRaceFilter();
  });
  afterEach(async () => {
    if (current) {
      await Promise.race([current.closeDb(), sleep(3_000)]);
      current = null;
    }
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  it('interactive context completes while every shared permit is held', async () => {
    // P 6: nested reserve 1, interactive reserve 2, shared capacity 3.
    const { db, lanes, middleware } = await loadFresh({ DB_POOL_MAX: '6', DB_POOL_INTERACTIVE_RESERVE: '2' });
    const gate = db.getRequestPoolAdmission()!;
    expect(gate.snapshot()).toMatchObject({ permits: 6, nestedReserve: 1, interactiveReserve: 2, sharedCapacity: 3 });

    let maxBackends = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        maxBackends = Math.max(maxBackends, await freshRequestPoolBackends());
        await sleep(50);
      }
    })();

    const startedAt = Date.now();
    const sleepers = Array.from({ length: 3 }, () =>
      lanes.runWithPoolLane('agent', () =>
        db.withDbAccessContext(ORG_CONTEXT, () => db.db.execute(sql`select pg_sleep(3)`))),
    );
    await waitFor(() => gate.snapshot().lanes.agent.inUse === 3, 5_000, 'three agent sleepers to hold the shared lane');

    // A 4th agent context: the shared lane is full, so it waits for a sleeper.
    let fourthDoneAt = 0;
    const fourth = lanes.runWithPoolLane('agent', () =>
      db.withDbAccessContext(ORG_CONTEXT, () => db.db.execute(sql`select 1`)))
      .then(() => { fourthDoneAt = Date.now(); });
    await waitFor(() => gate.snapshot().lanes.agent.waiting === 1, 2_000, 'the 4th agent context to queue');

    const app = consoleApp(db, middleware);

    const loginStarted = Date.now();
    const login = await app.request('/api/v1/auth/login', { method: 'POST' });
    const loginMs = Date.now() - loginStarted;
    expect(login.status).toBe(200);
    // The sleepers hold their permits for 3 s; generous for a loaded runner.
    expect(loginMs).toBeLessThan(1_500);

    const consoleStarted = Date.now();
    const devices = await app.request('/api/v1/devices');
    const consoleMs = Date.now() - consoleStarted;
    expect(devices.status).toBe(200);
    expect(consoleMs).toBeLessThan(1_500);

    // Neither console request waited for an agent release: every sleeper still
    // holds its permit and the 4th agent context is still queued.
    expect(gate.snapshot().lanes.agent).toMatchObject({ inUse: 3, waiting: 1 });
    expect(fourthDoneAt).toBe(0);

    await Promise.all([...sleepers, fourth]);
    expect(fourthDoneAt - startedAt).toBeGreaterThanOrEqual(2_900);

    sampling = false;
    await sampler;
    expect(maxBackends).toBeLessThanOrEqual(6);
    expect(gate.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
  }, 20_000);

  it('a signed-in user loads the device list through admission, the partner guard and auth while agents hold all they can', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });

    // P 6: nested reserve 1, interactive reserve 2, shared capacity 3. A short
    // acquire budget, so a request on the wrong lane fails instead of waiting.
    const { db, lanes, middleware } = await loadFresh({
      DB_POOL_MAX: '6', DB_POOL_INTERACTIVE_RESERVE: '2', DB_POOL_ACQUIRE_TIMEOUT_MS: '3000',
    });
    const gate = db.getRequestPoolAdmission()!;
    // The real chain, in index.ts order.
    const { agentAdmission } = await import('../../middleware/agentAdmission');
    const { partnerGuardWithExemptions } = await import('../../middleware/partnerGuard');
    const { deviceRoutes } = await import('../../routes/devices');
    const app = new Hono();
    app.use('*', agentAdmission());
    app.use('*', middleware.publicAuthPoolLane());
    app.use('*', partnerGuardWithExemptions);
    app.route('/api/v1/devices', deviceRoutes);
    const deviceList = () => app.request('/api/v1/devices', { headers: { Authorization: `Bearer ${env.token}` } });

    // Agents hold all three shared permits, and an escalation of one of them
    // holds the nested reserve: the most that agent work can ever hold.
    let releaseAgents!: () => void;
    const agentsReleased = new Promise<void>((resolve) => { releaseAgents = resolve; });
    const agents = Array.from({ length: 3 }, (_, i) =>
      lanes.runWithPoolLane('agent', () => db.withDbAccessContext(ORG_CONTEXT, async () => {
        if (i === 0) {
          await db.runOutsideDbContext(() => db.withSystemDbAccessContext(() => agentsReleased));
        }
        await agentsReleased;
      })));
    try {
      await waitFor(() => gate.snapshot().lanes.agent.inUse === 4, 10_000, 'agents to hold S + N');

      const res = await deviceList();
      const body = await res.json() as { data?: Array<{ id: string }>; code?: string };
      expect({ status: res.status, code: body.code }).toEqual({ status: 200, code: undefined });
      expect(body.data?.map((row) => row.id)).toEqual([device.id]);
      // No agent gave way for it.
      expect(gate.snapshot().lanes.agent.inUse).toBe(4);
    } finally {
      releaseAgents();
      await Promise.all(agents);
    }
    await waitFor(() => gate.snapshot().inUse === 0, 5_000, 'every permit to return');
  }, 240_000);

  it('with DB_POOL_INTERACTIVE_RESERVE=0 the grant order is the arrival order, as before lanes', async () => {
    // P 6 has a reserve by default, so this only holds if the variable is honoured.
    expect(interactiveReserveFor(6)).toBeGreaterThan(0);
    // Nested reserve 1, so 5 top-level permits and one shared queue.
    const { db, lanes, middleware } = await loadFresh({ DB_POOL_MAX: '6', DB_POOL_INTERACTIVE_RESERVE: '0' });
    const gate = db.getRequestPoolAdmission()!;
    expect(gate.snapshot()).toMatchObject({ interactiveReserve: 0, sharedCapacity: 5 });

    const holders = Array.from({ length: 5 }, () =>
      lanes.runWithPoolLane('agent', () =>
        db.withDbAccessContext(ORG_CONTEXT, () => db.db.execute(sql`select pg_sleep(1)`))),
    );
    await waitFor(() => gate.snapshot().inUse === 5, 5_000, 'five holders');

    const app = consoleApp(db, middleware);
    const order = recordGrants(db);
    const record = (_name: string) => async () => {
      await db.db.execute(sql`select pg_sleep(0.2)`);
    };
    const arrivals: Array<[string, () => Promise<unknown>]> = [
      ['agent', () => lanes.runWithPoolLane('agent', () => db.withDbAccessContext(ORG_CONTEXT, record('agent')))],
      ['console', () => lanes.runWithPoolLane('interactive', () => db.withDbAccessContext(ORG_CONTEXT, record('console')))],
      ['background', () => db.withSystemDbAccessContext(record('background'))],
      ['login', () => lanes.runWithPoolLane('interactive', () => db.withSystemDbAccessContext(record('login')), { unauthenticated: true })],
    ];
    const pending: Array<Promise<unknown>> = [];
    for (const [name, start] of arrivals) {
      pending.push(start());
      await waitFor(() => gate.snapshot().waiting === pending.length, 2_000, `${name} to queue`);
    }

    // A console login still works end to end with the reserve off; it just queues.
    const login = app.request('/api/v1/auth/login', { method: 'POST' });

    await Promise.all([...holders, ...pending]);
    expect((await login).status).toBe(200);
    // The four queued contexts, then the HTTP login that arrived last.
    expect(order).toEqual(['agent', 'console', 'background', 'login', 'login']);
  }, 20_000);

  it('with the default reserve the same arrivals put console work first (control for the test above)', async () => {
    const { db, lanes } = await loadFresh({ DB_POOL_MAX: '10', DB_POOL_INTERACTIVE_RESERVE: '' });
    const gate = db.getRequestPoolAdmission()!;
    // P 10: reserve 2, shared 7. Hold the whole top-level capacity (9).
    expect(gate.snapshot()).toMatchObject({ interactiveReserve: 2, sharedCapacity: 7 });
    const holders = [
      ...Array.from({ length: 7 }, () =>
        lanes.runWithPoolLane('agent', () => db.withDbAccessContext(ORG_CONTEXT, () => db.db.execute(sql`select pg_sleep(1)`)))),
      ...Array.from({ length: 2 }, () =>
        lanes.runWithPoolLane('interactive', () => db.withDbAccessContext(ORG_CONTEXT, () => db.db.execute(sql`select pg_sleep(1)`)))),
    ];
    await waitFor(() => gate.snapshot().inUse === 9, 5_000, 'nine holders');

    const order = recordGrants(db);
    const record = (_name: string) => async () => {
      await db.db.execute(sql`select pg_sleep(0.2)`);
    };
    const pending = [
      lanes.runWithPoolLane('agent', () => db.withDbAccessContext(ORG_CONTEXT, record('agent'))),
    ];
    await waitFor(() => gate.snapshot().waiting === 1, 2_000, 'agent to queue');
    pending.push(lanes.runWithPoolLane('interactive', () => db.withDbAccessContext(ORG_CONTEXT, record('console'))));
    await waitFor(() => gate.snapshot().waiting === 2, 2_000, 'console to queue');

    await Promise.all([...holders, ...pending]);
    expect(order).toEqual(['console', 'agent']);
  }, 20_000);
});
