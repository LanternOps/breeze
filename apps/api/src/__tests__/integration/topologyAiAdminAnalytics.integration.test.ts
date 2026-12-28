import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// The SDK transport must never run here: a real model call is a test bug.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: () => { throw new Error('SDK transport must not run in this suite'); }, tool: () => ({}), createSdkMcpServer: () => ({}) }));

import { aiRoutes } from '../../routes/ai';
import { aiSessions, aiToolExecutions, auditLogs, organizationUsers } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';
import { createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

/**
 * M4-D2 for the AI admin analytics reads (real Postgres, real routes): a
 * site-B-restricted holder of ai_sessions:read_all must not learn anything —
 * session id, tool arguments (site/node ids), counts, per-tool stats or audit
 * rows — about a topology session pinned to site A. The site filter runs in
 * SQL before aggregation and LIMIT; unpinned sessions are unaffected.
 */
const PERMS = [
  { resource: 'topology', action: 'read' }, { resource: 'devices', action: 'read' },
  { resource: 'ai_sessions', action: 'use' }, { resource: 'ai_sessions', action: 'read_all' },
];

async function mfaToken(env: TestEnvironment) {
  return createAccessToken({ sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID() });
}

async function insertSessionWithExecution(env: TestEnvironment, siteId: string | null, toolName: string) {
  const db = getTestDb();
  const [session] = await db.insert(aiSessions).values({
    orgId: env.organization.id, userId: env.user.id, model: 'claude-sonnet-5-5', title: `s-${toolName}`, type: siteId ? 'topology' : 'general', topologySiteId: siteId,
  }).returning();
  await db.insert(aiToolExecutions).values({
    sessionId: session!.id, toolName, toolInput: { site_id: siteId, node_id: `node-of-${toolName}` }, status: 'completed',
  });
  await db.insert(auditLogs).values({
    orgId: env.organization.id, actorType: 'user', actorId: env.user.id, action: `ai.tool.${toolName}`,
    resourceType: 'ai_session', resourceId: session!.id, result: 'success', details: { sessionId: session!.id, toolInput: { site_id: siteId } },
  });
  return session!.id;
}

async function restrict(env: TestEnvironment, siteIds: string[] | null) {
  await getTestDb().update(organizationUsers).set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

describe('AI admin analytics topology site isolation (M4-D2, real DB)', () => {
  let env: TestEnvironment;
  let ids: { a: string; b: string; general: string };
  let token: string;
  const app = () => new Hono().route('/ai', aiRoutes);
  const get = async <T>(path: string): Promise<T> => {
    const res = await app().request(path, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    return await res.json() as T;
  };

  beforeEach(async () => {
    env = await setupTestEnvironment({ rolePermissions: PERMS });
    const siteB = await createSite({ orgId: env.organization.id });
    ids = {
      a: await insertSessionWithExecution(env, env.site.id, 'get_topology'),
      b: await insertSessionWithExecution(env, siteB.id, 'get_link_health'),
      general: await insertSessionWithExecution(env, null, 'query_devices'),
    };
    token = await mfaToken(env);
    await restrict(env, [siteB.id]);
  });

  it('tool-executions: a site-A topology session never appears in the list, counts or per-tool stats', async () => {
    type Body = { summary: { total: number; byTool: Array<{ toolName: string }> }; executions: Array<{ sessionId: string }> };
    const body = await get<Body>(`/ai/admin/tool-executions?orgId=${env.organization.id}`);
    expect(body.executions.map((e) => e.sessionId).sort()).toEqual([ids.b, ids.general].sort());
    expect(body.summary.total).toBe(2);
    expect(body.summary.byTool.map((t) => t.toolName).sort()).toEqual(['get_link_health', 'query_devices']);
  });

  it('security-events: an audit row about a site-A topology session is withheld', async () => {
    const body = await get<{ data: Array<{ resourceId: string }> }>(`/ai/admin/security-events?orgId=${env.organization.id}`);
    expect(body.data.map((e) => e.resourceId).sort()).toEqual([ids.b, ids.general].sort());
  });

  // #4342 W4 (plan correction 9): the audit filter fails CLOSED. A row naming a
  // session that no longer exists (retention hard-deleted it) cannot be shown
  // to be about a visible session, so a restricted reader does not get it.
  async function insertOrphanAuditRow(): Promise<string> {
    const ghostId = randomUUID();
    await getTestDb().insert(auditLogs).values({
      orgId: env.organization.id, actorType: 'user', actorId: env.user.id, action: 'ai.tool.get_topology',
      resourceType: 'ai_session', resourceId: ghostId, result: 'success', details: { sessionId: ghostId },
    });
    return ghostId;
  }

  it("security-events ('sites' viewer): a row whose session no longer exists is withheld; in-site and unpinned rows are not", async () => {
    const ghost = await insertOrphanAuditRow();
    const body = await get<{ data: Array<{ resourceId: string }> }>(`/ai/admin/security-events?orgId=${env.organization.id}`);
    const seen = body.data.map((e) => e.resourceId);
    expect(seen).not.toContain(ghost);
    expect(seen).not.toContain(ids.a);
    expect(seen.sort()).toEqual([ids.b, ids.general].sort());
  });

  it("security-events ('none' viewer): only the unpinned session's row survives; topology and missing-session rows are withheld", async () => {
    // Without topology:read the visibility is kind 'none' (own env: the shared one holds topology:read).
    env = await setupTestEnvironment({ rolePermissions: PERMS.filter((p) => p.resource !== 'topology') });
    const pinned = await insertSessionWithExecution(env, env.site.id, 'get_topology');
    const unpinned = await insertSessionWithExecution(env, null, 'query_devices');
    const ghost = await insertOrphanAuditRow();
    token = await mfaToken(env);
    const body = await get<{ data: Array<{ resourceId: string }> }>(`/ai/admin/security-events?orgId=${env.organization.id}`);
    const seen = body.data.map((e) => e.resourceId);
    expect(seen).toEqual([unpinned]);
    expect(seen).not.toContain(pinned);
    expect(seen).not.toContain(ghost);
  });

  it('security-events (unrestricted reader): no filter, so a missing-session row is still listed', async () => {
    await restrict(env, null);
    const ghost = await insertOrphanAuditRow();
    const body = await get<{ data: Array<{ resourceId: string }> }>(`/ai/admin/security-events?orgId=${env.organization.id}`);
    expect(body.data.map((e) => e.resourceId).sort()).toEqual([ids.a, ids.b, ids.general, ghost].sort());
  });

  it('an unrestricted topology reader still sees every session', async () => {
    await restrict(env, null);
    const body = await get<{ executions: Array<{ sessionId: string }> }>(`/ai/admin/tool-executions?orgId=${env.organization.id}`);
    expect(body.executions).toHaveLength(3);
  });

  // The approvals and denials lists are filtered in SQL, so an older row is
  // found however many newer rows of other kinds there are.
  async function insertExecution(sessionId: string, row: Partial<typeof aiToolExecutions.$inferInsert> & { toolName: string }) {
    const [created] = await getTestDb().insert(aiToolExecutions)
      .values({ sessionId, toolInput: {}, status: 'completed', ...row }).returning({ id: aiToolExecutions.id });
    return created!.id;
  }
  type Executions = { summary: { total: number }; truncated: boolean; executions: Array<{ id: string; toolName: string }> };
  const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

  it('needsApproval=true: finds an old action behind newer reads, by the guardrail table', async () => {
    const wanted = [
      await insertExecution(ids.general, { toolName: 'manage_software_deployments', toolInput: { action: 'create' }, createdAt: hoursAgo(30) }),
      await insertExecution(ids.general, { toolName: 'execute_command', toolInput: { commandType: 'kill_process' }, status: 'rejected', createdAt: hoursAgo(31) }),
      await insertExecution(ids.b, { toolName: 'run_script', toolInput: { scriptId: 'x' }, createdAt: hoursAgo(32) }),
      // A read by the table, that was put to a person all the same.
      await insertExecution(ids.general, { toolName: 'query_devices', approvedAt: hoursAgo(33), createdAt: hoursAgo(33) }),
      // A released MCP call: its own input is under `target`, so its recorded tier decides.
      await insertExecution(ids.general, { toolName: 'manage_services', toolInput: { source: 'mcp', toolName: 'manage_services', tier: 3, target: {} }, createdAt: hoursAgo(34) }),
    ];
    // Not listed: a read action of a Tier 3 tool, a chat's own event log read,
    // a released read, and an action in a session on a site the caller cannot read.
    await insertExecution(ids.general, { toolName: 'manage_services', toolInput: { action: 'list' } });
    await insertExecution(ids.general, { toolName: 'execute_command', toolInput: { commandType: 'event_logs_query' } });
    await insertExecution(ids.general, { toolName: 'manage_services', toolInput: { source: 'mcp', toolName: 'manage_services', tier: 1, target: {} } });
    await insertExecution(ids.a, { toolName: 'run_script' });
    for (let i = 0; i < 6; i += 1) await insertExecution(ids.general, { toolName: 'query_devices' });

    const body = await get<Executions>(`/ai/admin/tool-executions?orgId=${env.organization.id}&needsApproval=true&limit=5`);
    expect(body.executions.map((e) => e.id)).toEqual(wanted);
    expect(body).toMatchObject({ summary: { total: 5 }, truncated: false });

    const cut = await get<Executions>(`/ai/admin/tool-executions?orgId=${env.organization.id}&needsApproval=true&limit=2`);
    expect(cut.executions.map((e) => e.id)).toEqual(wanted.slice(0, 2));
    expect(cut.truncated).toBe(true);
  });

  it('status takes several values, and refuses one it does not know', async () => {
    const failed = await insertExecution(ids.general, { toolName: 'query_devices', status: 'failed', createdAt: hoursAgo(2) });
    const refused = await insertExecution(ids.general, { toolName: 'query_devices', status: 'refused', createdAt: hoursAgo(1) });
    await insertExecution(ids.a, { toolName: 'get_topology', status: 'failed' });
    const body = await get<Executions>(`/ai/admin/tool-executions?orgId=${env.organization.id}&status=failed,refused`);
    expect(body.executions.map((e) => e.id)).toEqual([refused, failed]);
    const res = await app().request(`/ai/admin/tool-executions?orgId=${env.organization.id}&status=nope`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(400);
  });

  it('security-events denied=true: finds an old denial behind newer events, within the caller\'s sites', async () => {
    const audit = (sessionId: string, action: string, result: 'success' | 'denied', timestamp: Date) => getTestDb().insert(auditLogs).values({
      orgId: env.organization.id, actorType: 'user', actorId: env.user.id, action, resourceType: 'ai_session', resourceId: sessionId, result, timestamp,
    }).returning({ id: auditLogs.id }).then((rows) => rows[0]!.id);
    const older = await audit(ids.general, 'ai.tool.run_script', 'denied', hoursAgo(20));
    const newer = await audit(ids.b, 'ai.security.tool_blocked', 'success', hoursAgo(10));
    await audit(ids.a, 'ai.tool.get_topology', 'denied', hoursAgo(5));
    type Body = { data: Array<{ id: string }>; truncated: boolean };
    const body = await get<Body>(`/ai/admin/security-events?orgId=${env.organization.id}&denied=true&limit=2`);
    expect(body.data.map((e) => e.id)).toEqual([newer, older]);
    expect(body.truncated).toBe(false);
    const cut = await get<Body>(`/ai/admin/security-events?orgId=${env.organization.id}&denied=true&limit=1`);
    expect(cut.data.map((e) => e.id)).toEqual([newer]);
    expect(cut.truncated).toBe(true);
  });
});
