import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// The SDK transport must never run here: a real model call is a test bug.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: () => { throw new Error('SDK transport must not run in this suite'); }, tool: () => ({}), createSdkMcpServer: () => ({}) }));

import { aiRoutes } from '../../routes/ai';
import { TOOL_DISCOVERY_READ_TIMEOUT_MS } from '../../routes/aiToolDiscovery';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { getDbPoolMax } from '../../db/poolSize';
import { aiMessages, aiSessions, aiToolExecutions, aiToolSearchEvents, organizationUsers, organizations } from '../../db/schema';
import { discoveryReadTestSeam, readDiscoveryRows, type DiscoveryRows } from '../../services/aiToolDiscoveryInputs';
import { loadDiscoveryInput } from '../../services/llm/__scripts__/discovery-report.loader';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';
import { createOrganization, createPartner, createSite, createUser, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

/**
 * #12421 W04: GET /ai/admin/tool-discovery on real Postgres and real routes.
 * The report reads users' search queries, so every read must stay inside the
 * requested org, the caller's site visibility and the window, and must run
 * under the caller's request context (RLS as the caller), never the system
 * context the W01 CLI loader uses. Seeding runs on the admin connection so it
 * is never what is measured; every read under test runs as breeze_app.
 */
const PERMS = [
  { resource: 'topology', action: 'read' }, { resource: 'devices', action: 'read' },
  { resource: 'ai_sessions', action: 'use' }, { resource: 'ai_sessions', action: 'read_all' },
];
const DAY_MS = 24 * 3600 * 1000;

async function mfaToken(env: TestEnvironment, scope: 'organization' | 'partner') {
  return createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id,
    orgId: scope === 'organization' ? env.organization.id : null, partnerId: env.partner.id,
    scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

interface Seeded { sessionId: string }

/**
 * One question in `orgId`: a user message, one empty ToolSearch carrying
 * `query`, the turn row, one executed `tool` call and one dropped (-32602)
 * call of `droppedTool`. Every row is stamped `at`.
 */
async function seedQuestion(orgId: string, opts: {
  query: string; tool: string; droppedTool: string; at?: Date; topologySiteId?: string | null;
}): Promise<Seeded> {
  const admin = getTestDb() as any;
  const at = opts.at ?? new Date(Date.now() - 60_000);
  // A user of the organization: its administrators may read the words of this session.
  const [org] = await admin.select({ partnerId: organizations.partnerId }).from(organizations).where(eq(organizations.id, orgId));
  const asker = await createUser({ partnerId: org!.partnerId, orgId, email: `asker-${randomUUID()}@example.com` });
  const [session] = await admin.insert(aiSessions).values({
    orgId, userId: asker.id, model: 'claude-test', sdkSessionId: `sdk-${randomUUID()}`,
    type: opts.topologySiteId ? 'topology' : 'general', topologySiteId: opts.topologySiteId ?? null,
  }).returning({ id: aiSessions.id });
  const sessionId = session!.id as string;
  const [message] = await admin.insert(aiMessages).values({
    sessionId, role: 'user', content: 'synthetic question', createdAt: new Date(at.getTime() - 1000),
  }).returning({ id: aiMessages.id });
  const common = { sessionId, turnMessageId: message!.id, surface: 'chat', surfaceFingerprint: 'fp-test', createdAt: at };
  await admin.insert(aiToolSearchEvents).values([
    {
      ...common, kind: 'search', toolUseId: `toolu_${randomUUID().slice(0, 12)}`, roundTripId: `msg_${randomUUID().slice(0, 12)}`,
      query: opts.query, maxResults: 5, selectMode: false, resultToolNames: [], calledToolNames: [], empty: true,
    },
    { ...common, kind: 'turn', searches: 1, searchOnlyRoundTrips: 1, workRoundTrips: 1, firstCallAfterSearches: 1, aborted: false },
  ]);
  await admin.insert(aiToolExecutions).values({
    sessionId, toolName: opts.tool, toolInput: { status: 'online' }, status: 'completed',
    discovery: 'always_loaded', toolUseId: `toolu_${randomUUID().slice(0, 12)}`, createdAt: at,
  });
  await admin.insert(aiMessages).values({
    sessionId, role: 'tool_result', toolName: opts.droppedTool, toolUseId: `toolu_${randomUUID().slice(0, 12)}`,
    toolOutput: { error: `MCP error -32602: Input validation error: Invalid arguments for tool ${opts.droppedTool}`, droppedBeforeExecution: true }, createdAt: at,
  });
  return { sessionId };
}

type Body = {
  turns: number; searches: number;
  topEmptyQueries: Array<{ query: string; count: number }>;
  perTool: Array<{ tool: string; calls: number; schemaInvalid: number }>;
};

function app() {
  return new Hono().route('/ai', aiRoutes);
}

async function request(token: string, path: string): Promise<Response> {
  return app().request(path, { headers: { Authorization: `Bearer ${token}` } });
}

async function getBody(token: string, path: string): Promise<Body> {
  const res = await request(token, path);
  expect(res.status).toBe(200);
  return await res.json() as Body;
}

const toolsOf = (body: Body) => body.perTool.map((t) => t.tool).sort();
const queriesOf = (body: Body) => body.topEmptyQueries.map((q) => q.query).sort();

describe('GET /ai/admin/tool-discovery (real DB)', () => {
  it('a partner reader of two orgs gets only the requested org\'s rows', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: PERMS });
    const orgA = env.organization.id;
    const orgB = (await createOrganization({ partnerId: env.partner.id })).id;
    await seedQuestion(orgA, { query: 'alpha print spooler stuck', tool: 'query_devices', droppedTool: 'manage_processes' });
    await seedQuestion(orgB, { query: 'bravo backup job failed', tool: 'manage_services', droppedTool: 'run_script' });
    const token = await mfaToken(env, 'partner');

    const a = await getBody(token, `/ai/admin/tool-discovery?orgId=${orgA}`);
    expect(a.turns).toBe(1);
    expect(a.searches).toBe(1);
    expect(queriesOf(a)).toEqual(['alpha print spooler stuck']);
    expect(toolsOf(a)).toEqual(['manage_processes', 'query_devices']);
    expect(a.perTool.find((t) => t.tool === 'manage_processes')!.schemaInvalid).toBe(1);
    expect(JSON.stringify(a)).not.toContain('bravo');

    const b = await getBody(token, `/ai/admin/tool-discovery?orgId=${orgB}`);
    expect(queriesOf(b)).toEqual(['bravo backup job failed']);
    expect(toolsOf(b)).toEqual(['manage_services', 'run_script']);
    expect(JSON.stringify(b)).not.toContain('alpha');
  });

  it('a partner reader gets 403 for an org under another partner, and 400 org_required with no org', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: PERMS });
    const otherPartner = await createPartner();
    const foreignOrg = (await createOrganization({ partnerId: otherPartner.id })).id;
    await seedQuestion(foreignOrg, { query: 'charlie vpn tunnel down', tool: 'manage_services', droppedTool: 'run_script' });
    const token = await mfaToken(env, 'partner');

    const denied = await request(token, `/ai/admin/tool-discovery?orgId=${foreignOrg}`);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('charlie');

    // No org chosen: an explicit 400, not an all-zero report that reads as "no activity".
    const noOrg = await request(token, '/ai/admin/tool-discovery');
    expect(noOrg.status).toBe(400);
    expect((await noOrg.json() as { code?: string }).code).toBe('org_required');
  });

  it('a reader without ai_sessions:read_all is refused for its own org', async () => {
    const env = await setupTestEnvironment({
      rolePermissions: PERMS.filter((p) => !(p.resource === 'ai_sessions' && p.action === 'read_all')),
    });
    await seedQuestion(env.organization.id, { query: 'delta outlook keeps crashing', tool: 'query_devices', droppedTool: 'manage_processes' });
    const token = await mfaToken(env, 'organization');

    const res = await request(token, `/ai/admin/tool-discovery?orgId=${env.organization.id}`);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('delta');

    // Control: the same reader with the permission gets the report.
    const allowed = await setupTestEnvironment({ rolePermissions: PERMS });
    await seedQuestion(allowed.organization.id, { query: 'echo outlook keeps crashing', tool: 'query_devices', droppedTool: 'manage_processes' });
    expect(queriesOf(await getBody(await mfaToken(allowed, 'organization'), '/ai/admin/tool-discovery'))).toEqual(['echo outlook keeps crashing']);
  });

  it('an org reader gets 403 for another org and never sees its rows by default', async () => {
    const env = await setupTestEnvironment({ rolePermissions: PERMS });
    const orgA = env.organization.id;
    const orgB = (await createOrganization({ partnerId: env.partner.id })).id;
    await seedQuestion(orgA, { query: 'alpha disk almost full', tool: 'query_devices', droppedTool: 'manage_processes' });
    await seedQuestion(orgB, { query: 'bravo printer offline', tool: 'manage_services', droppedTool: 'run_script' });
    const token = await mfaToken(env, 'organization');

    const denied = await request(token, `/ai/admin/tool-discovery?orgId=${orgB}`);
    expect(denied.status).toBe(403);

    const own = await getBody(token, '/ai/admin/tool-discovery');
    expect(queriesOf(own)).toEqual(['alpha disk almost full']);
    expect(JSON.stringify(own)).not.toContain('bravo');
  });

  it('counts only rows inside the window and refuses a window over 31 days', async () => {
    const env = await setupTestEnvironment({ rolePermissions: PERMS });
    const orgA = env.organization.id;
    await seedQuestion(orgA, { query: 'alpha recent question', tool: 'query_devices', droppedTool: 'manage_processes' });
    await seedQuestion(orgA, {
      query: 'alpha old question', tool: 'get_fleet_health', droppedTool: 'run_script', at: new Date(Date.now() - 20 * DAY_MS),
    });
    const token = await mfaToken(env, 'organization');

    const week = await getBody(token, '/ai/admin/tool-discovery');
    expect(queriesOf(week)).toEqual(['alpha recent question']);
    expect(toolsOf(week)).toEqual(['manage_processes', 'query_devices']);

    const since = new Date(Date.now() - 30 * DAY_MS).toISOString();
    const month = await getBody(token, `/ai/admin/tool-discovery?since=${since}`);
    expect(queriesOf(month)).toEqual(['alpha old question', 'alpha recent question']);
    expect(month.turns).toBe(2);

    const tooWide = new Date(Date.now() - 40 * DAY_MS).toISOString();
    expect((await request(token, `/ai/admin/tool-discovery?since=${tooWide}`)).status).toBe(400);
  });

  it('withholds a topology session pinned to a site the reader cannot read', async () => {
    const env = await setupTestEnvironment({ rolePermissions: PERMS });
    const orgA = env.organization.id;
    const siteB = await createSite({ orgId: orgA });
    await seedQuestion(orgA, {
      query: 'alpha pinned elsewhere', tool: 'get_topology', droppedTool: 'manage_processes', topologySiteId: env.site.id,
    });
    await seedQuestion(orgA, {
      query: 'alpha pinned here', tool: 'get_link_health', droppedTool: 'run_script', topologySiteId: siteB.id,
    });
    await seedQuestion(orgA, { query: 'alpha unpinned', tool: 'query_devices', droppedTool: 'file_operations' });
    await getTestDb().update(organizationUsers).set({ siteIds: [siteB.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, orgA)));
    await clearPermissionCache(env.user.id);
    const token = await mfaToken(env, 'organization');

    const body = await getBody(token, '/ai/admin/tool-discovery');
    expect(queriesOf(body)).toEqual(['alpha pinned here', 'alpha unpinned']);
    expect(toolsOf(body)).not.toContain('get_topology');
    expect(toolsOf(body)).not.toContain('manage_processes');
  });
});

describe('readDiscoveryRows runs under the caller context (real DB)', () => {
  function orgContext(orgId: string): DbAccessContext {
    return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
  }
  const window = () => ({ since: new Date(Date.now() - DAY_MS), until: new Date() });
  const sizes = (rows: DiscoveryRows) => ({
    searchEvents: rows.searchEvents.length,
    executions: rows.executions.length,
    droppedResults: rows.droppedResults.length,
    userTurns: rows.userTurns.length,
    sessions: rows.sessions.length,
  });
  const EMPTY = { searchEvents: 0, executions: 0, droppedResults: 0, userTurns: 0, sessions: 0 };
  const ONE_QUESTION = { searchEvents: 2, executions: 1, droppedResults: 1, userTurns: 1, sessions: 1 };

  it('an org-A context asking for org B reads nothing; the same call in system scope reads B (control)', async () => {
    const env = await setupTestEnvironment({ rolePermissions: PERMS });
    const orgA = env.organization.id;
    const orgB = (await createOrganization({ partnerId: env.partner.id })).id;
    await seedQuestion(orgA, { query: 'alpha own', tool: 'query_devices', droppedTool: 'manage_processes' });
    await seedQuestion(orgB, { query: 'bravo foreign', tool: 'manage_services', droppedTool: 'run_script' });

    const own = await withDbAccessContext(orgContext(orgA), () => readDiscoveryRows({ sessions: { orgId: orgA }, ...window() }));
    expect(sizes(own)).toEqual(ONE_QUESTION);

    const forged = await withDbAccessContext(orgContext(orgA), () => readDiscoveryRows({ sessions: { orgId: orgB }, ...window() }));
    expect(sizes(forged)).toEqual(EMPTY);

    // Control: the rows exist and the same call returns them once RLS is lifted,
    // so the empty result above is the caller's context at work.
    const lifted = await withSystemDbAccessContext(() => readDiscoveryRows({ sessions: { orgId: orgB }, ...window() }));
    expect(sizes(lifted)).toEqual(ONE_QUESTION);
    expect(lifted.searchEvents.some((e) => e.query === 'bravo foreign')).toBe(true);
  });

  // #13042: as the caller, so row security applies: it lets a condition into the index only
  // when its operator is leakproof. A timestamp compared with a timestamptz is not.
  it('finds the messages of the window in the index, not by reading every message of the sessions', async () => {
    const env = await setupTestEnvironment({ rolePermissions: PERMS });
    const { since, until } = window();
    const plan = JSON.stringify(await withDbAccessContext(orgContext(env.organization.id), async () => {
      // The test tables are too small to prefer an index by themselves.
      for (const off of ['enable_seqscan', 'enable_hashjoin', 'enable_mergejoin']) await db.execute(sql.raw(`SET LOCAL ${off} = off`));
      return db.execute(sql`EXPLAIN ${db.select({ id: aiMessages.id }).from(aiMessages).where(and(
        eq(aiMessages.role, 'user'), gte(aiMessages.createdAt, since), lte(aiMessages.createdAt, until),
        inArray(aiMessages.sessionId, db.select({ id: aiSessions.id }).from(aiSessions).where(eq(aiSessions.orgId, env.organization.id))),
      ))}`);
    }));
    expect(plan).toContain('ai_messages_session_created_idx');
    expect(plan).toMatch(/Index Cond: \(\(session_id = [^"]*created_at >= [^"]*created_at <= /);
  });
});

describe('the report reads are time-bounded on the request path only (real DB)', () => {
  // Hosted databases are I/O-bound: a request must not be able to run a long
  // scan. The route runs the reads under SET LOCAL statement_timeout; the CLI's
  // system-scope path has no such bound.
  const OVER_LIMIT_S = (TOOL_DISCOVERY_READ_TIMEOUT_MS + 2_000) / 1_000;
  const sleepPastLimit = () => db.execute(sql`select pg_sleep(${OVER_LIMIT_S})`);
  // One pooled connection's limit against its own session default (reset_val),
  // so a limit leaked by any earlier request in this file shows up too.
  const connectionKeepsItsDefault = () => withSystemDbAccessContext(async () => {
    const rows = await db.execute(sql`
      select setting = reset_val as clean, pg_sleep(0.3)
      from pg_catalog.pg_settings where name = 'statement_timeout'`) as unknown as Array<{ clean: boolean }>;
    return rows[0]!.clean;
  });

  afterEach(() => {
    discoveryReadTestSeam.beforeReads = null;
  });

  it('a read past the limit answers 503 report_timeout; the next request and every pooled connection are unaffected', async () => {
    const env = await setupTestEnvironment({ rolePermissions: PERMS });
    await seedQuestion(env.organization.id, { query: 'foxtrot wifi drops hourly', tool: 'query_devices', droppedTool: 'manage_processes' });
    const token = await mfaToken(env, 'organization');

    discoveryReadTestSeam.beforeReads = sleepPastLimit;
    const started = Date.now();
    const slow = await request(token, '/ai/admin/tool-discovery');
    const elapsed = Date.now() - started;
    expect(slow.status).toBe(503);
    expect(await slow.json()).toEqual({ error: 'The tool-discovery report took too long to build', code: 'report_timeout' });
    // Cut at the limit, not after the full sleep.
    expect(elapsed).toBeLessThan(OVER_LIMIT_S * 1_000);

    discoveryReadTestSeam.beforeReads = null;
    expect(queriesOf(await getBody(token, '/ai/admin/tool-discovery'))).toEqual(['foxtrot wifi drops hourly']);

    // SET LOCAL only: hold as many transactions as the pool has connections, so
    // every pooled connection reports its limit, and none kept the report's.
    const seen = await Promise.all(Array.from({ length: getDbPoolMax() }, () => connectionKeepsItsDefault()));
    expect(seen.every(Boolean)).toBe(true);
  }, 60_000);

  it('the CLI path (system scope) has no time bound', async () => {
    const env = await setupTestEnvironment({ rolePermissions: PERMS });
    await seedQuestion(env.organization.id, { query: 'golf slow logon', tool: 'query_devices', droppedTool: 'manage_processes' });

    discoveryReadTestSeam.beforeReads = sleepPastLimit;
    const loaded = await loadDiscoveryInput({ orgId: env.organization.id, since: new Date(Date.now() - DAY_MS), until: new Date() });
    expect(loaded.searchEvents.some((e) => e.query === 'golf slow logon')).toBe(true);
  }, 60_000);
});
