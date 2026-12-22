/**
 * #13884 — the agent-auth device lookup (agentAuthMiddleware's
 * `devices ⋈ organizations` select, run on every agent HTTP request) is a
 * server-prepared statement on its context transaction's own connection.
 *
 * What is measured, on the wire: every test loads a FRESH `db` module with a
 * one-connection request pool (DB_POOL_MAX=1) pointed at an in-process proxy
 * (helpers/pgWireProxy.ts) that logs each Parse / Describe / Flush / Bind /
 * Execute / Sync the pool sends. The middleware is imported from that same
 * fresh module graph and driven through a Hono app with a real bearer token,
 * so the statement under test is the production one, not a re-declared query.
 *
 * Unprepared, postgres.js sends a parameterised statement describe-first:
 * Parse + Describe + Flush, waits for the reply, then Bind + Execute + Sync —
 * two exchanges on every execution. Prepared, the first execution on a
 * connection costs the same, and every later one is Bind + Execute + Sync.
 *
 * The tenancy case runs with `plan_cache_mode = force_generic_plan` on that
 * connection (a startup parameter, so it holds for the whole session) and
 * alternates devices of two organizations plus the unknown and suspended cases
 * the lookup tells apart, checking each answer is the right tenant's row.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { startPgWireProxy, type FrontendLogEntry, type PgWireProxy } from './helpers/pgWireProxy';
import { createOrganization, createPartner, createSite, createDevice } from './db-utils';
import { getTestDb } from './setup';

const APP_URL = process.env.DATABASE_URL_APP;
const describeIf = APP_URL ? describe : describe.skip;
const ORIGINAL_ENV = { ...process.env };
const REQUEST_POOL_APPLICATION_NAME = 'breeze-api';

/** The lookup's SQL text, as drizzle renders it (unchanged by #13884). */
function isAuthLookup(query: string | null): boolean {
  return query !== null
    && query.includes('from "devices" inner join "organizations"')
    && query.includes('where "devices"."agent_id" = $1');
}

type DbModule = typeof import('../../db');
type AgentAuthModule = typeof import('../../middleware/agentAuth');
type NegativeCacheModule = typeof import('../../middleware/agentAuthNegativeCache');
type RedisModule = typeof import('../../services/redis');

interface FreshGraph {
  db: DbModule;
  agentAuth: AgentAuthModule;
  negativeCache: NegativeCacheModule;
  redis: RedisModule;
}

let proxy: PgWireProxy | null = null;
let current: FreshGraph | null = null;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function loadFreshGraph(env: Record<string, string>): Promise<FreshGraph> {
  vi.resetModules();
  Object.assign(process.env, env);
  const db = await import('../../db');
  const agentAuth = await import('../../middleware/agentAuth');
  const negativeCache = await import('../../middleware/agentAuthNegativeCache');
  const redis = await import('../../services/redis');
  current = { db, agentAuth, negativeCache, redis };
  return current;
}

async function startProxy(): Promise<PgWireProxy> {
  const target = new URL(APP_URL!);
  proxy = await startPgWireProxy(
    { host: target.hostname, port: Number(target.port || 5432) },
    { recordFrontend: true },
  );
  return proxy;
}

/** The proxied request-pool URL, optionally with extra startup parameters. */
function proxiedUrl(p: PgWireProxy, startupParams: Record<string, string> = {}): string {
  const url = new URL(p.urlFor(APP_URL!));
  for (const [key, value] of Object.entries(startupParams)) url.searchParams.set(key, value);
  return url.toString();
}

interface StatementExecution {
  connectionId: number;
  parses: number;
  describes: number;
  flushes: number;
  binds: number;
  executes: number;
  /** Client→server waits for this statement: one per Flush, plus the Sync. */
  exchanges: number;
}

/**
 * Splits the request pool's frontend log at each Sync (postgres.js ends every
 * extended-protocol statement with one) and keeps the executions of the auth
 * lookup: the segments in which a Parse, Describe or Bind names its SQL.
 */
function authLookupExecutions(log: readonly FrontendLogEntry[]): StatementExecution[] {
  const executions: StatementExecution[] = [];
  const open = new Map<number, FrontendLogEntry[]>();
  for (const entry of log) {
    if (entry.applicationName !== REQUEST_POOL_APPLICATION_NAME) continue;
    const segment = open.get(entry.connectionId) ?? [];
    segment.push(entry);
    open.set(entry.connectionId, segment);
    if (entry.type !== 'S') continue;
    open.delete(entry.connectionId);
    if (!segment.some((m) => (m.type === 'P' || m.type === 'D' || m.type === 'B') && isAuthLookup(m.query))) continue;
    const count = (type: FrontendLogEntry['type']) => segment.filter((m) => m.type === type).length;
    executions.push({
      connectionId: entry.connectionId,
      parses: count('P'),
      describes: count('D'),
      flushes: count('H'),
      binds: count('B'),
      executes: count('E'),
      exchanges: count('H') + 1,
    });
  }
  return executions;
}

interface SeededDevice {
  deviceId: string;
  agentId: string;
  orgId: string;
  partnerId: string;
  token: string;
}

async function seedDevice(options: { suspended?: boolean } = {}): Promise<SeededDevice> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const { id } = await createDevice({ orgId: org.id, siteId: site.id });
  const token = `brz_${randomUUID().replace(/-/g, '')}`;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const [row] = await getTestDb().execute<{ agent_id: string }>(sql`
    UPDATE devices
       SET agent_token_hash = ${tokenHash},
           status = 'online',
           agent_token_suspended_at = ${options.suspended ? sql`now()` : sql`NULL`}
     WHERE id = ${id}::uuid
     RETURNING agent_id
  `);
  if (!row) throw new Error('seedDevice: update matched no row');
  return { deviceId: id, agentId: row.agent_id, orgId: org.id, partnerId: partner.id, token };
}

/**
 * agentAuthMiddleware from the fresh graph in front of a stub that echoes the
 * agent context it set. `heartbeat` is a self-managed action, so no request-long
 * org transaction follows the lookup: the lookup's own transaction is the only
 * one the request opens for it.
 */
async function authRequest(graph: FreshGraph, agentId: string, token: string): Promise<Response> {
  const { Hono } = await import('hono');
  const app = new Hono();
  app.use('/api/v1/agents/:id/*', graph.agentAuth.agentAuthMiddleware);
  app.post('/api/v1/agents/:id/heartbeat', (c) => c.json({ agent: c.get('agent') }));
  app.onError((err, c) => {
    const status = (err as { status?: number }).status ?? 500;
    return c.json({ error: err.message }, status as 401);
  });
  return app.request(`/api/v1/agents/${agentId}/heartbeat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
}

/**
 * Clears this device's rate-limit windows (keys naming its device, agent or
 * org id) so a long run measures the lookup, not a 429.
 */
async function resetAgentRateLimits(graph: FreshGraph, device: SeededDevice): Promise<void> {
  const redis = graph.redis.getRedis();
  if (!redis) return;
  const ids = [device.deviceId, device.agentId, device.orgId];
  const keys = (await redis.keys('*rate*')).filter((key) => ids.some((id) => key.includes(id)));
  if (keys.length > 0) await redis.del(...keys);
}

async function expectAuthenticatedAs(graph: FreshGraph, device: SeededDevice): Promise<void> {
  const res = await authRequest(graph, device.agentId, device.token);
  const body = await res.json() as { agent?: Record<string, unknown>; error?: string };
  expect(res.status, `auth as ${device.agentId}: ${JSON.stringify(body)}`).toBe(200);
  expect(body.agent).toMatchObject({
    deviceId: device.deviceId,
    agentId: device.agentId,
    orgId: device.orgId,
    partnerId: device.partnerId,
  });
}

describeIf('agent-auth device lookup is server-prepared (#13884)', () => {
  afterEach(async () => {
    if (current) {
      await Promise.race([current.db.closeDb(), sleep(3_000)]);
      await Promise.race([current.redis.closeRedis(), sleep(3_000)]);
      current = null;
    }
    await proxy?.close();
    proxy = null;
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  it('parses once per connection: later lookups are one Bind + Execute exchange', async () => {
    const device = await seedDevice();
    const p = await startProxy();
    const graph = await loadFreshGraph({ DATABASE_URL_APP: proxiedUrl(p), DB_POOL_MAX: '1' });

    for (let i = 0; i < 5; i++) await expectAuthenticatedAs(graph, device);

    const executions = authLookupExecutions(p.frontendLog);
    expect(executions).toHaveLength(5);
    // One warmed connection carried every lookup.
    expect(new Set(executions.map((e) => e.connectionId)).size).toBe(1);

    const [first, ...later] = executions;
    // First execution on the connection: Parse + Describe, then Bind + Execute.
    expect(first).toMatchObject({ parses: 1, describes: 1, binds: 1, executes: 1 });
    for (const [index, execution] of later.entries()) {
      expect(execution, `lookup #${index + 2}`).toMatchObject({
        parses: 0,
        describes: 0,
        flushes: 0,
        binds: 1,
        executes: 1,
        exchanges: 1,
      });
    }
  });

  it('measures Parse/Describe/Bind/Execute over 100 lookups on one connection', async () => {
    const device = await seedDevice();
    const p = await startProxy();
    const graph = await loadFreshGraph({ DATABASE_URL_APP: proxiedUrl(p), DB_POOL_MAX: '1' });

    for (let i = 0; i < 100; i++) {
      if (i % 20 === 0) await resetAgentRateLimits(graph, device);
      await expectAuthenticatedAs(graph, device);
    }

    const executions = authLookupExecutions(p.frontendLog);
    const total = (key: keyof StatementExecution) => executions.reduce((sum, e) => sum + e[key], 0);
    const counts = {
      lookups: executions.length,
      connections: new Set(executions.map((e) => e.connectionId)).size,
      parse: total('parses'),
      describe: total('describes'),
      flush: total('flushes'),
      bind: total('binds'),
      execute: total('executes'),
      exchanges: total('exchanges'),
    };
    console.log('[#13884] auth lookup wire counts, 100 lookups:', JSON.stringify(counts));
    expect(counts).toEqual({
      lookups: 100,
      connections: 1,
      parse: 1,
      describe: 1,
      flush: 1,
      bind: 100,
      execute: 100,
      exchanges: 101,
    });
  });

  it('returns the right tenant\'s row on every call under force_generic_plan', async () => {
    const deviceA = await seedDevice();
    const deviceB = await seedDevice();
    const suspended = await seedDevice({ suspended: true });
    expect(deviceA.orgId).not.toBe(deviceB.orgId);
    expect(deviceA.partnerId).not.toBe(deviceB.partnerId);

    const p = await startProxy();
    const graph = await loadFreshGraph({
      DATABASE_URL_APP: proxiedUrl(p, { plan_cache_mode: 'force_generic_plan' }),
      DB_POOL_MAX: '1',
    });

    // The setting is in effect on the request pool's (only) connection.
    const [mode] = await graph.db.withSystemDbAccessContext(async () =>
      (await graph.db.db.execute(sql`select current_setting('plan_cache_mode') as mode`)) as unknown as Array<{ mode: string }>,
    );
    expect(mode?.mode).toBe('force_generic_plan');

    const tokenHashOf = (token: string) => createHash('sha256').update(token).digest('hex');
    const expectRejected = async (agentId: string, token: string, kind: string) => {
      const res = await authRequest(graph, agentId, token);
      expect(res.status, `${kind} for ${agentId}`).toBe(401);
      // The lookup told the two refusals apart: the middleware cached the kind it decided.
      expect(graph.negativeCache.agentAuthNegativeCache.lookup('rest', agentId, tokenHashOf(token))).toBe(kind);
    };
    const unknown = async () =>
      expectRejected(`agent-${randomUUID()}`, `brz_${randomUUID().replace(/-/g, '')}`, 'device_not_found');

    const sequence: Array<() => Promise<void>> = [
      () => expectAuthenticatedAs(graph, deviceA),
      () => expectAuthenticatedAs(graph, deviceB),
      unknown,
      () => expectAuthenticatedAs(graph, deviceA),
      () => expectRejected(suspended.agentId, suspended.token, 'token_suspended'),
      () => expectAuthenticatedAs(graph, deviceB),
      unknown,
      () => expectAuthenticatedAs(graph, deviceA),
      () => expectAuthenticatedAs(graph, deviceB),
      () => expectAuthenticatedAs(graph, deviceA),
      unknown,
      () => expectAuthenticatedAs(graph, deviceB),
    ];
    for (const step of sequence) await step();

    const executions = authLookupExecutions(p.frontendLog);
    expect(executions).toHaveLength(sequence.length);
    expect(new Set(executions.map((e) => e.connectionId)).size).toBe(1);

    // Every lookup after the first ran the one prepared statement, and the
    // server planned it generically (pg_prepared_statements, PG 14+, same session).
    const statementNames = new Set(
      p.frontendLog
        .filter((m) => m.type === 'B' && isAuthLookup(m.query))
        .map((m) => m.statementName),
    );
    expect(statementNames.size).toBe(1);
    const [name] = [...statementNames];
    expect(name).not.toBe('');
    const [plans] = (await graph.db.withSystemDbAccessContext(async () =>
      graph.db.db.execute(sql`
        select generic_plans::int as generic, custom_plans::int as custom
          from pg_prepared_statements
         where name = ${name}
      `),
    )) as unknown as Array<{ generic: number; custom: number }>;
    expect(plans).toEqual({ generic: sequence.length, custom: 0 });
  });

  /**
   * A prepared query is bound to the handle it was prepared from. With one
   * connection, a query prepared once from the FIRST request's transaction and
   * reused would still land inside the current request's transaction by
   * accident (verified: the case above stays green under that mutation), and
   * one prepared from the root `db` would wait on the only connection. So this
   * case uses more: an org-B context holds the connection the first lookup
   * warmed, and the lookups made meanwhile must run on their own transaction's
   * connection (parsing there once) and answer for their own tenant. Under the
   * reuse mutation device A's lookup runs inside the org-B transaction, RLS
   * hides the row, and the request is refused.
   */
  it('prepares on each request\'s own transaction connection, never another context\'s', async () => {
    const deviceA = await seedDevice();
    const deviceB = await seedDevice();
    const p = await startProxy();
    const graph = await loadFreshGraph({ DATABASE_URL_APP: proxiedUrl(p), DB_POOL_MAX: '3' });

    await expectAuthenticatedAs(graph, deviceA); // warms connection X

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => { entered = resolve; });
    const held = graph.db.withDbAccessContext(
      {
        scope: 'organization',
        orgId: deviceB.orgId,
        accessibleOrgIds: [deviceB.orgId],
        accessiblePartnerIds: null,
        userId: null,
        currentPartnerId: null,
      },
      async () => {
        // Parameterised, so it goes over the extended protocol the proxy logs.
        await graph.db.db.execute(sql`select ${'held'}::text as held_marker`);
        entered();
        await gate;
      },
    );
    await holding;
    try {
      await expectAuthenticatedAs(graph, deviceA);
      await expectAuthenticatedAs(graph, deviceB);
      await expectAuthenticatedAs(graph, deviceA);
    } finally {
      release();
      await held;
    }

    const executions = authLookupExecutions(p.frontendLog);
    expect(executions).toHaveLength(4);
    const [warm, ...whileHeld] = executions;
    // Precondition: the held context's own statement ran on the warmed connection.
    const heldConnections = p.frontendLog
      .filter((m) => m.type === 'P' && (m.query ?? '').includes('as held_marker'))
      .map((m) => m.connectionId);
    expect(heldConnections, 'the held context took the warmed connection').toEqual([warm!.connectionId]);
    // The held context took the warmed connection, so the lookups made
    // meanwhile ran on another one, which prepared the statement for itself.
    for (const execution of whileHeld) expect(execution.connectionId).not.toBe(warm!.connectionId);
    expect(whileHeld.map((e) => e.parses)).toEqual([1, 0, 0]);
  });
});
