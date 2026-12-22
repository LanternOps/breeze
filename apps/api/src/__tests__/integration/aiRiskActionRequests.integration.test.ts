/**
 * GET /ai/admin/action-requests on real Postgres and real routes: the second
 * source of the AI risk tabs. It lists the action requests of one organization
 * and period that the Approvals page shows this caller, one row per action.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: () => { throw new Error('SDK transport must not run in this suite'); }, tool: () => ({}), createSdkMcpServer: () => ({}) }));

import { aiRoutes } from '../../routes/ai';
import { approvalRoutes } from '../../routes/approvals';
import { actionIntents, aiSessions, aiToolExecutions, approvalRequests, organizationUsers } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';
import { createOrganization, createSite, createUser, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { insertDevice, runValues } from './agentRunLineageFixtures';
import { aiAgentRuns, aiAgents } from '../../db/schema';
import { getTestDb } from './setup';

const PERMS = [
  { resource: 'ai_sessions', action: 'use' }, { resource: 'ai_sessions', action: 'read_all' },
  { resource: 'approvals', action: 'decide' }, { resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' },
];
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

type Row = { id: string; toolName: string; status: string; errorMessage: string | null; targetSummary: string; createdAt: string };
type Body = { data: Row[]; truncated: boolean; completeSince: string | null; organizationRequired?: boolean };

describe('GET /ai/admin/action-requests (real DB)', () => {
  let env: TestEnvironment;
  let token: string;
  const app = () => new Hono().route('/ai', aiRoutes).route('/approvals', approvalRoutes);
  const request = async (path: string) => app().request(path, { headers: { Authorization: `Bearer ${token}` } });
  const list = async (query = ''): Promise<Body> => {
    const res = await request(`/ai/admin/action-requests?orgId=${env.organization.id}${query}`);
    expect(res.status).toBe(200);
    return await res.json() as Body;
  };
  const ids = (body: Body) => body.data.map((r) => r.id);

  beforeEach(async () => {
    env = await setupTestEnvironment({ rolePermissions: PERMS });
    token = await createAccessToken({ sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID() });
  });

  /** A request, by default an MCP one that needs a second person, with an approval row for `approver`. */
  async function insertRequest(over: Partial<NewActionIntent> = {}, approver: string | null = env.user.id): Promise<string> {
    const [row] = await getTestDb().insert(actionIntents).values({
      orgId: env.organization.id, partnerId: env.partner.id, requestedByUserId: env.user.id, source: 'mcp_api', originPrincipalKind: 'api_key',
      actionName: 'restore_snapshot', actionVersion: 1, arguments: { snapshotId: 'synthetic-argument' }, argumentDigest: 'b'.repeat(64),
      targetSummary: 'Restore a snapshot', impactSummary: 'Overwrites files', riskTier: 3, approvalScope: 'four_eyes',
      idempotencyKey: randomUUID(), correlationId: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000), status: 'pending_approval', ...over,
    } as NewActionIntent).returning({ id: actionIntents.id });
    if (approver) {
      await getTestDb().insert(approvalRequests).values({
        userId: approver, requestingClientLabel: 'MCP', actionLabel: 'x', actionToolName: 'restore_snapshot', actionArguments: {}, riskTier: 'high',
        riskSummary: 'x', status: 'pending', expiresAt: new Date(Date.now() + 3_600_000), intentId: row!.id,
      });
    }
    return row!.id;
  }

  it('lists waiting and denied requests that never ran in a session, newest first, without their arguments', async () => {
    const waiting = await insertRequest({ createdAt: hoursAgo(1) });
    const denied = await insertRequest({ status: 'rejected', createdAt: hoursAgo(2) });
    await insertRequest({ createdAt: hoursAgo(24 * 9) });
    const body = await list();
    expect(ids(body)).toEqual([waiting, denied]);
    expect(body).toMatchObject({ truncated: false, completeSince: null });
    expect(body.data[0]).toMatchObject({ toolName: 'restore_snapshot', status: 'pending', errorMessage: null, targetSummary: 'Restore a snapshot' });
    expect(body.data[1]).toMatchObject({ status: 'rejected', errorMessage: 'the approval was denied, so it did not run' });
    expect(JSON.stringify(body)).not.toContain('synthetic-argument');
    expect(ids(await list('&status=rejected,failed'))).toEqual([denied]);
    expect(ids(await list('&status=pending'))).toEqual([waiting]);
    expect((await request(`/ai/admin/action-requests?orgId=${env.organization.id}&status=nope`)).status).toBe(400);
    expect((await request(`/ai/admin/action-requests?orgId=${env.organization.id}&since=nope`)).status).toBe(400);
  });

  it('shows what Approvals shows this caller and nothing else', async () => {
    const other = await createUser({ partnerId: env.partner.id, orgId: env.organization.id });
    const mine = await insertRequest({ createdAt: hoursAgo(1) });
    const ownSupervised = await insertRequest({ approvalScope: 'supervised', createdAt: hoursAgo(2) });
    // No row for this caller; a supervised request of someone else.
    await insertRequest({}, other.id);
    await insertRequest({ approvalScope: 'supervised', requestedByUserId: other.id });
    const seen = ids(await list());
    expect(seen).toEqual([mine, ownSupervised]);
    const pending = await (await request('/approvals/pending')).json() as { approvals: Array<{ intentId: string }> };
    expect(pending.approvals.map((a) => a.intentId).sort()).toEqual([...seen].sort());
  });

  it('a request of an agent run follows the site limit of the caller, as in Approvals', async () => {
    const db = getTestDb();
    const siteB = await createSite({ orgId: env.organization.id });
    const [agent] = await db.insert(aiAgents).values({ orgId: env.organization.id, partnerId: null, kind: 'triage', name: 'Triage', createdBy: env.user.id }).returning();
    const proposal = async (siteId: string) => {
      const device = await insertDevice(env.organization.id, siteId);
      const [run] = await db.insert(aiAgentRuns).values({ ...runValues(agent!.id, env.organization.id, randomUUID()), deviceId: device.id }).returning();
      return insertRequest({
        requestedByUserId: null, requestingAgentRunId: run!.id, source: 'ai_agent', originPrincipalKind: 'ai_agent', approvalScope: 'supervised',
        actionName: 'manage_services', arguments: { action: 'restart', deviceId: device.id, serviceName: 'x' }, scopeKind: 'device', scopeDeviceId: device.id,
      });
    };
    const onA = await proposal(env.site.id);
    const onB = await proposal(siteB.id);
    expect(ids(await list()).sort()).toEqual([onA, onB].sort());

    await db.update(organizationUsers).set({ siteIds: [siteB.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
    await clearPermissionCache(env.user.id);
    expect(ids(await list())).toEqual([onB]);
  });

  it('leaves out a request that the tool executions already list', async () => {
    const ran = await insertRequest({ status: 'completed', createdAt: hoursAgo(3) });
    const only = await insertRequest({ status: 'completed', createdAt: hoursAgo(2) });
    const [session] = await getTestDb().insert(aiSessions).values({ orgId: env.organization.id, userId: env.user.id, model: 'external-mcp', type: 'mcp' }).returning();
    const [execution] = await getTestDb().insert(aiToolExecutions)
      .values({ sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'completed', intentId: ran }).returning();
    expect(ids(await list())).toEqual([only]);
    const res = await request(`/ai/admin/tool-executions?orgId=${env.organization.id}&needsApproval=true`);
    expect(((await res.json()) as { executions: Array<{ id: string }> }).executions.map((e) => e.id)).toEqual([execution!.id]);
  });

  it('keeps a request whose execution is in a session this caller cannot read', async () => {
    // Without topology:read, a session pinned to a site is withheld.
    const id = await insertRequest({ status: 'completed' });
    const [session] = await getTestDb().insert(aiSessions)
      .values({ orgId: env.organization.id, userId: env.user.id, model: 'claude-sonnet-5-5', type: 'topology', topologySiteId: env.site.id }).returning();
    await getTestDb().insert(aiToolExecutions).values({ sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'completed', intentId: id });
    expect(ids(await list())).toEqual([id]);
  });

  it('with a status, leaves out only what the tool executions list for it', async () => {
    const [session] = await getTestDb().insert(aiSessions).values({ orgId: env.organization.id, userId: env.user.id, model: 'external-mcp', type: 'mcp' }).returning();
    const withExecution = async (status: 'completed' | 'rejected' | 'refused') => {
      const id = await insertRequest({ status: 'rejected' });
      await getTestDb().insert(aiToolExecutions).values({ sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status, intentId: id });
      return id;
    };
    const hiddenThere = await withExecution('completed');
    await withExecution('rejected');
    await withExecution('refused');
    expect(ids(await list('&status=failed,rejected'))).toEqual([hiddenThere]);
    expect(ids(await list())).toEqual([]);
  });

  it('a tool call left waiting shows how its request ended, once, under every filter', async () => {
    const [session] = await getTestDb().insert(aiSessions).values({ orgId: env.organization.id, userId: env.user.id, model: 'claude-sonnet-5-5' }).returning();
    const settled = await insertRequest({ status: 'completed' });
    const waiting = await insertRequest();
    const [call, open] = await getTestDb().insert(aiToolExecutions).values([settled, waiting].map((intentId, i) => (
      { sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'pending' as const, intentId, createdAt: hoursAgo(i + 1) }
    ))).returning();
    const calls = async (status = '') => {
      const res = await request(`/ai/admin/tool-executions?orgId=${env.organization.id}&needsApproval=true${status}`);
      expect(res.status).toBe(200);
      const body = await res.json() as { executions: Array<{ id: string; status: string }>; summary: { byStatus: object } };
      return { rows: body.executions.map((e) => [e.id, e.status]), byStatus: body.summary.byStatus };
    };
    expect(await calls()).toEqual({ rows: [[call!.id, 'completed'], [open!.id, 'pending']], byStatus: { completed: 1, pending: 1 } });
    expect((await calls('&status=pending')).rows).toEqual([[open!.id, 'pending']]);
    expect((await calls('&status=approved,completed')).rows).toEqual([[call!.id, 'completed']]);
    for (const query of ['', '&status=pending', '&status=approved,completed']) expect(ids(await list(query))).toEqual([]);
  });

  it('a caller who may no longer decide a request does not see it', async () => {
    const id = await insertRequest();
    const viewer = await setupTestEnvironment({ rolePermissions: PERMS.filter((p) => p.resource !== 'approvals') });
    expect(ids(await list())).toEqual([id]);
    env = viewer;
    token = await createAccessToken({ sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID() });
    await insertRequest();
    expect(ids(await list())).toEqual([]);
  });

  it('a partner user reads the same rule for an organization of the partner, and must choose one', async () => {
    env = await setupTestEnvironment({ scope: 'partner', rolePermissions: PERMS });
    token = await createAccessToken({ sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID() });
    const other = await createUser({ partnerId: env.partner.id, orgId: env.organization.id });
    const mine = await insertRequest();
    await insertRequest({}, other.id);
    expect(ids(await list())).toEqual([mine]);
    expect(await (await request('/ai/admin/action-requests')).json()).toMatchObject({ data: [], organizationRequired: true });
  });

  it('says where the list was cut, also when the cut rows are not shown', async () => {
    const other = await createUser({ partnerId: env.partner.id, orgId: env.organization.id });
    const newest = await insertRequest({ createdAt: hoursAgo(1) });
    const hiddenAt = hoursAgo(2);
    await insertRequest({ createdAt: hiddenAt, approvalScope: 'supervised', requestedByUserId: other.id });
    await insertRequest({ createdAt: hoursAgo(3) });
    const body = await list('&limit=2');
    expect(ids(body)).toEqual([newest]);
    expect(body).toMatchObject({ truncated: true, completeSince: hiddenAt.toISOString() });
  });

  it('asks for an organization, and refuses one the caller cannot access', async () => {
    const foreign = await createOrganization({ partnerId: env.partner.id });
    expect((await request(`/ai/admin/action-requests?orgId=${foreign.id}`)).status).toBe(403);
    env = await setupTestEnvironment({ rolePermissions: PERMS.filter((p) => p.action !== 'read_all') });
    token = await createAccessToken({ sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID() });
    expect((await request(`/ai/admin/action-requests?orgId=${env.organization.id}`)).status).toBe(403);
  });
});
