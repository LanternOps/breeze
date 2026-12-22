/**
 * GET /ai/admin/action-requests on real Postgres and real routes: the second
 * source of the AI risk tabs. It lists the action requests of one organization
 * and period that the Approvals page shows this caller, one row per action.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: () => { throw new Error('SDK transport must not run in this suite'); }, tool: () => ({}), createSdkMcpServer: () => ({}) }));

/** How many requests the access rule judges at the same time. */
const checks = vi.hoisted(() => ({ now: 0, most: 0 }));
vi.mock('../../services/approvals/liveAuthorization', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/approvals/liveAuthorization')>();
  const isIntentRowVisibleToUser: typeof real.isIntentRowVisibleToUser = async (...args) => {
    checks.now += 1;
    checks.most = Math.max(checks.most, checks.now);
    try {
      return await real.isIntentRowVisibleToUser(...args);
    } finally {
      checks.now -= 1;
    }
  };
  return { ...real, isIntentRowVisibleToUser };
});

import { aiRoutes } from '../../routes/ai';
import { approvalRoutes } from '../../routes/approvals';
import { actionIntents, aiSessions, aiToolExecutions, approvalRequests, organizationUsers } from '../../db/schema';
import { permissions, rolePermissions } from '../../db/schema';
import type { ActionIntentStatus } from '../../db/schema/actionIntents';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, createOrganization, createRole, createSite, createUser, grantRolePermissions, setupTestEnvironment, type TestEnvironment,
} from './db-utils';
import { insertDevice, runValues } from './agentRunLineageFixtures';
import { aiAgentRuns, aiAgents } from '../../db/schema';
import { getTestDb } from './setup';

const PERMS = [
  { resource: 'ai_sessions', action: 'use' }, { resource: 'ai_sessions', action: 'read_all' },
  { resource: 'approvals', action: 'decide' }, { resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' },
  { resource: 'backup', action: 'read' },
];
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

type Row = { id: string; toolName: string; status: string; errorMessage: string | null; actionLabel: string; createdAt: string };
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

  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
    env = await setupTestEnvironment({ rolePermissions: PERMS });
    token = await createAccessToken({ sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID() });
  });

  type Person = { id: string; email: string };
  type Ask = {
    /** Who asks; by default the caller, who then decides alone. */
    by?: Person;
    /** A second person must decide `restore_snapshot`; the requester decides `manage_services`. */
    toolName?: 'restore_snapshot' | 'manage_services';
    input?: Record<string, unknown>;
    createdAt?: Date;
    /** How the request ended, written as the settling code writes it. */
    status?: ActionIntentStatus;
    errorCode?: string;
    result?: Record<string, unknown>;
  };

  /** Someone else of the organization, with the caller's role. */
  async function colleague(): Promise<Person> {
    const user = await createUser({ partnerId: env.partner.id, orgId: env.organization.id });
    const role = await createRole({ scope: 'organization', orgId: env.organization.id });
    await grantRolePermissions(role.id, PERMS);
    await assignUserToOrganization(user.id, env.organization.id, role.id);
    return { id: user.id, email: user.email };
  }

  async function settle(id: string, { createdAt, status, errorCode, result }: Ask) {
    await getTestDb().transaction(async (tx) => {
      // `created_at` is immutable: only a test ages a request.
      if (createdAt) {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.update(actionIntents).set({ createdAt }).where(eq(actionIntents.id, id));
        await tx.execute(sql`SET LOCAL session_replication_role = origin`);
      }
      if (status) {
        const decidedAt = new Date();
        await tx.update(actionIntents).set({ status, decidedAt, errorCode: errorCode ?? null, result: result ?? null }).where(eq(actionIntents.id, id));
        await tx.update(approvalRequests).set({ status: status === 'rejected' ? 'denied' : status === 'expired' ? 'expired' : 'approved', decidedAt })
          .where(eq(approvalRequests.intentId, id));
      }
    });
  }

  /** A request filed by the production function, so each stored field has its real form. */
  async function ask(over: Ask = {}): Promise<string> {
    const { by = env.user, toolName = 'restore_snapshot' } = over;
    const input = over.input ?? (toolName === 'restore_snapshot'
      ? { snapshotId: randomUUID(), deviceId: randomUUID() }
      : { action: 'restart', deviceId: randomUUID(), serviceName: 'Spooler' });
    const orgId = env.organization.id;
    const auth = {
      principal: { kind: 'user_session' }, user: { id: by.id, email: by.email, name: 'Requester', isPlatformAdmin: false },
      token: { sub: by.id, email: by.email, roleId: env.role.id, orgId, partnerId: env.partner.id, scope: 'organization', type: 'access', mfa: true },
      partnerId: env.partner.id, orgId, scope: 'organization', accessibleOrgIds: [orgId], ...buildOrgAccessClosures([orgId]),
    } as unknown as AuthContext;
    const intent = await createActionIntent(auth, { toolName, input, source: 'chat' });
    expect(intent.status).toBe('pending_approval');
    await settle(intent.id, over);
    return intent.id;
  }

  /** The request of an agent run on a device of `siteId`: whoever could restart the service there decides. */
  async function askAsAgent(siteId: string, over: Ask = {}): Promise<string> {
    const db = getTestDb();
    const policy = {
      enabled: true, mode: 'shadow' as const, model: null, toolAllowlist: ['manage_services'],
      protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] }, limits: {}, triggers: {},
      recipients: { userIds: [], roleIds: [] }, instructions: null, cooldownSeconds: 900,
    };
    let [agent] = await db.select().from(aiAgents).where(eq(aiAgents.partnerId, env.partner.id));
    agent ??= (await db.insert(aiAgents)
      .values({ ...policy, partnerId: env.partner.id, orgId: null, kind: 'triage', name: 'Triage', createdBy: env.user.id } as never).returning())[0];
    const device = await insertDevice(env.organization.id, siteId);
    const [run] = await db.insert(aiAgentRuns).values({
      ...runValues(agent!.id, env.organization.id, randomUUID()), deviceId: device.id,
      policySnapshot: { schemaVersion: 1, agentId: agent!.id, kind: 'triage', effective: policy, resolvedAt: new Date().toISOString() } as never,
    }).returning();
    const auth = buildAgentAuthContext(
      { id: agent!.id, orgId: null, partnerId: env.partner.id, name: 'Triage', kind: 'triage' },
      { id: run!.id, orgId: env.organization.id, deviceId: device.id, deviceSiteId: siteId },
      { id: env.organization.id, partnerId: env.partner.id },
    );
    const intent = await createActionIntent(auth, {
      toolName: 'manage_services', input: { action: 'restart', deviceId: device.id, serviceName: 'Spooler' }, source: 'ai_agent',
    });
    expect(intent.status).toBe('pending_approval');
    await settle(intent.id, over);
    return intent.id;
  }

  async function limitCallerToSite(siteId: string) {
    await getTestDb().update(organizationUsers).set({ siteIds: [siteId] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
    await clearPermissionCache(env.user.id);
  }

  /** The title of each waiting request on the Approvals page, by request. */
  async function approvalsTitles(): Promise<Map<string, string>> {
    const { approvals } = await (await request('/approvals/pending')).json() as { approvals: Array<{ intentId: string; actionLabel: string }> };
    return new Map(approvals.map((a) => [a.intentId, a.actionLabel]));
  }

  it('lists waiting and denied requests that never ran in a session, newest first', async () => {
    const waiting = await ask({ createdAt: hoursAgo(1) });
    const denied = await ask({ status: 'rejected', createdAt: hoursAgo(2) });
    await ask({ createdAt: hoursAgo(24 * 9) });
    const body = await list();
    expect(ids(body)).toEqual([waiting, denied]);
    expect(body).toMatchObject({ truncated: false, completeSince: null });
    expect(body.data[0]).toMatchObject({ toolName: 'restore_snapshot', status: 'pending', errorMessage: null });
    expect(body.data[1]).toMatchObject({ status: 'rejected', errorMessage: 'the approval was denied, so it did not run' });
    expect(ids(await list('&status=rejected,failed'))).toEqual([denied]);
    expect(ids(await list('&status=pending'))).toEqual([waiting]);
    expect((await request(`/ai/admin/action-requests?orgId=${env.organization.id}&status=nope`)).status).toBe(400);
    expect((await request(`/ai/admin/action-requests?orgId=${env.organization.id}&since=nope`)).status).toBe(400);
  });

  it('titles a request as the Approvals page does, and returns none of its arguments', async () => {
    const restore = { snapshotId: randomUUID(), deviceId: randomUUID(), selectedPaths: ['C:\\Payroll\\synthetic-2026.xlsx', '/srv/synthetic-ledger.db'] };
    const device = await insertDevice(env.organization.id, env.site.id);
    const service = { action: 'restart', deviceId: device.id, serviceName: 'synthetic-service' };
    await ask({ input: restore, createdAt: hoursAgo(1) });
    await ask({ toolName: 'manage_services', input: service, createdAt: hoursAgo(2) });
    const body = await list();
    const titles = await approvalsTitles();
    expect(titles.size).toBe(2);
    expect(body.data.map((row) => row.actionLabel)).toEqual(body.data.map((row) => titles.get(row.id)));
    // The title names the service and the device by name, as Approvals does.
    expect(body.data[1]!.actionLabel).toContain(service.serviceName);
    expect(body.data[1]!.actionLabel).toContain(device.hostname);
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual(['actionLabel', 'createdAt', 'decidedAt', 'errorMessage', 'id', 'source', 'status', 'toolName']);
    }
    const stored = await getTestDb().select({ arguments: actionIntents.arguments }).from(actionIntents).where(inArray(actionIntents.id, ids(body)));
    const leaves = (value: unknown): string[] => (value && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [String(value)]);
    const values = leaves(stored);
    expect(values).toEqual(expect.arrayContaining([...leaves(restore), ...leaves(service)]));
    const untitled = leaves({ ...body, data: body.data.map(({ actionLabel: _title, ...row }) => row) }).join('\n');
    for (const value of values) expect(untitled).not.toContain(value);
    for (const value of leaves(restore)) expect(JSON.stringify(leaves(body))).not.toContain(JSON.stringify(value).slice(1, -1));
  });

  it('shows what Approvals shows this caller and nothing else', async () => {
    const mine = await ask({ createdAt: hoursAgo(1) });
    const ownSupervised = await ask({ toolName: 'manage_services', createdAt: hoursAgo(2) });
    // The caller's own request that a colleague decides; a request a colleague decides for themselves.
    const other = await colleague();
    await ask();
    await ask({ by: other, toolName: 'manage_services' });
    const seen = ids(await list());
    expect(seen).toEqual([mine, ownSupervised]);
    expect([...(await approvalsTitles()).keys()].sort()).toEqual([...seen].sort());
  });

  it('a request of an agent run follows the site limit of the caller, as in Approvals', async () => {
    const siteB = await createSite({ orgId: env.organization.id });
    const onA = await askAsAgent(env.site.id);
    const onB = await askAsAgent(siteB.id);
    expect(ids(await list()).sort()).toEqual([onA, onB].sort());

    await limitCallerToSite(siteB.id);
    expect(ids(await list())).toEqual([onB]);
  });

  it('judges requests a few at a time, and keeps them newest first', async () => {
    const siteB = await createSite({ orgId: env.organization.id });
    const asked: string[] = [];
    for (let i = 0; i < 13; i++) asked.push(await askAsAgent(i % 3 === 0 ? env.site.id : siteB.id, { createdAt: hoursAgo(i + 1) }));
    await limitCallerToSite(siteB.id);
    checks.most = 0;
    expect(ids(await list())).toEqual(asked.filter((_, i) => i % 3 !== 0));
    expect(checks.most).toBeGreaterThan(1);
    expect(checks.most).toBeLessThanOrEqual(5);
  });

  it('leaves out a request that the tool executions already list', async () => {
    const ran = await ask({ status: 'completed', createdAt: hoursAgo(3) });
    const only = await ask({ status: 'completed', createdAt: hoursAgo(2) });
    const [session] = await getTestDb().insert(aiSessions).values({ orgId: env.organization.id, userId: env.user.id, model: 'external-mcp', type: 'mcp' }).returning();
    const [execution] = await getTestDb().insert(aiToolExecutions)
      .values({ sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'completed', intentId: ran }).returning();
    expect(ids(await list())).toEqual([only]);
    const res = await request(`/ai/admin/tool-executions?orgId=${env.organization.id}&needsApproval=true`);
    expect(((await res.json()) as { executions: Array<{ id: string }> }).executions.map((e) => e.id)).toEqual([execution!.id]);
  });

  it('keeps a request whose execution is in a session this caller cannot read', async () => {
    // Without topology:read, a session pinned to a site is withheld.
    const id = await ask({ status: 'completed' });
    const [session] = await getTestDb().insert(aiSessions)
      .values({ orgId: env.organization.id, userId: env.user.id, model: 'claude-sonnet-5-5', type: 'topology', topologySiteId: env.site.id }).returning();
    await getTestDb().insert(aiToolExecutions).values({ sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'completed', intentId: id });
    expect(ids(await list())).toEqual([id]);
  });

  it('with a status, leaves out only what the tool executions list for it', async () => {
    const [session] = await getTestDb().insert(aiSessions).values({ orgId: env.organization.id, userId: env.user.id, model: 'external-mcp', type: 'mcp' }).returning();
    const withExecution = async (status: 'completed' | 'rejected' | 'refused') => {
      const id = await ask({ status: 'rejected' });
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
    const settled = await ask({ status: 'completed' });
    const waiting = await ask();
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

  it('a tool call whose request ended without running says why, in the same words', async () => {
    const [session] = await getTestDb().insert(aiSessions).values({ orgId: env.organization.id, userId: env.user.id, model: 'claude-sonnet-5-5' }).returning();
    const ends: Array<[Ask, string, string | null]> = [
      [{ status: 'rejected' }, 'rejected', 'the approval was denied, so it did not run'],
      [{ status: 'expired' }, 'expired', 'the approval expired, so it did not run'],
      [{ status: 'cancelled' }, 'cancelled', 'the action was cancelled, so it did not run'],
      [{ status: 'failed', errorCode: 'execution_failed', result: { error: 'The snapshot is gone', internal: 'synthetic-result' } }, 'failed', 'The snapshot is gone'],
      [{ status: 'failed', errorCode: 'bad_result', result: { error: { internal: 'synthetic-result' } } }, 'failed', 'bad_result'],
      [{ status: 'failed', errorCode: 'device_offline' }, 'failed', 'device_offline'],
      [{ status: 'completed', result: { internal: 'synthetic-result' } }, 'completed', null],
      [{}, 'pending', null],
    ];
    const expected: Array<[string, string, string | null]> = [];
    for (const [i, [end, status, reason]] of ends.entries()) {
      const [call] = await getTestDb().insert(aiToolExecutions).values({
        sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'pending', intentId: await ask(end), createdAt: hoursAgo(i + 1),
      }).returning();
      expected.push([call!.id, status, reason]);
    }
    // A call that has its own ending keeps its own words.
    const [own] = await getTestDb().insert(aiToolExecutions).values({
      sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'rejected', errorMessage: 'Denied in the chat',
      intentId: await ask({ status: 'rejected' }), createdAt: hoursAgo(ends.length + 1),
    }).returning();
    expected.push([own!.id, 'rejected', 'Denied in the chat']);
    // One that was closed with its request, without words of its own, gives the reason of the request.
    const [closed] = await getTestDb().insert(aiToolExecutions).values({
      sessionId: session!.id, toolName: 'restore_snapshot', toolInput: {}, status: 'rejected',
      intentId: await ask({ status: 'rejected' }), createdAt: hoursAgo(ends.length + 2),
    }).returning();
    expected.push([closed!.id, 'rejected', 'the approval was denied, so it did not run']);
    const res = await request(`/ai/admin/tool-executions?orgId=${env.organization.id}`);
    const text = await res.text();
    const { executions } = JSON.parse(text) as { executions: Array<Record<string, unknown>> };
    expect(executions.map((e) => [e.id, e.status, e.errorMessage])).toEqual(expected);
    expect(text).not.toContain('synthetic-result');
    expect(Object.keys(executions[0]!).filter((key) => /^(intent|request|raw)/i.test(key))).toEqual(['intentId']);
  });

  it('a caller who may no longer decide a request does not see it', async () => {
    const id = await ask();
    expect(ids(await list())).toEqual([id]);
    const [decide] = await getTestDb().select({ id: permissions.id }).from(permissions)
      .where(and(eq(permissions.resource, 'approvals'), eq(permissions.action, 'decide')));
    await getTestDb().delete(rolePermissions).where(and(eq(rolePermissions.roleId, env.role.id), eq(rolePermissions.permissionId, decide!.id)));
    await clearPermissionCache(env.user.id);
    expect(ids(await list())).toEqual([]);
  });

  it('a partner user reads the same rule for an organization of the partner, and must choose one', async () => {
    env = await setupTestEnvironment({ scope: 'partner', rolePermissions: PERMS });
    token = await createAccessToken({ sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID() });
    const mine = await ask();
    const other = await colleague();
    await ask();
    await ask({ by: other, toolName: 'manage_services' });
    expect(ids(await list())).toEqual([mine]);
    expect(await (await request('/ai/admin/action-requests')).json()).toMatchObject({ data: [], organizationRequired: true });
  });

  it('says where the list was cut, also when the cut rows are not shown', async () => {
    const siteB = await createSite({ orgId: env.organization.id });
    const newest = await askAsAgent(siteB.id, { createdAt: hoursAgo(1) });
    const hiddenAt = hoursAgo(2);
    await askAsAgent(env.site.id, { createdAt: hiddenAt });
    await askAsAgent(siteB.id, { createdAt: hoursAgo(3) });
    await limitCallerToSite(siteB.id);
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
