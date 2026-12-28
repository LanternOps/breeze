/**
 * A device group save and the membership it implies commit together or not at
 * all, against real Postgres as `breeze_app`.
 *
 * The app's error handler turns a thrown error into a 500 response without
 * ending the request's transaction with an error, so a save whose membership
 * evaluation fails must undo its own write. Proven for each caller of the save
 * path: the group routes (create and update), the legacy `/devices/groups`
 * update and the assistant's `manage_groups` update. A filter that runs out
 * of time anywhere in a save answers the filter preview's timeout response
 * (`FILTER_PREVIEW_TIMEOUT_STATUS`), and nothing is written.
 */
import './setup';

import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';

const evaluation = vi.hoisted(() => ({ fail: false, timeout: false }));

vi.mock('../../services/groupMembership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/groupMembership')>();
  return {
    ...actual,
    evaluateGroupMembership: async (...args: Parameters<typeof actual.evaluateGroupMembership>) => {
      if (evaluation.fail) throw new Error('membership evaluation failed');
      if (evaluation.timeout) {
        const { FilterQueryTimeoutError } = await import('../../services/filterEngine');
        throw new FilterQueryTimeoutError();
      }
      return actual.evaluateGroupMembership(...args);
    },
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import { groupRoutes } from '../../routes/groups';
import { groupsRoutes as legacyGroupRoutes } from '../../routes/devices/groups';
import { executeTool } from '../../services/aiTools';
import { buildDbAccessContext, type AuthContext } from '../../middleware/auth';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';
import { FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS } from '../../services/filterPreviewTimeout';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const WEB_RULE = { operator: 'AND' as const, conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }] };
const WINDOWS_RULE = { operator: 'AND' as const, conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

interface Fixture { env: TestEnvironment; token: string; app: Hono; deviceIds: string[] }

async function setup(): Promise<Fixture> {
  evaluation.fail = false;
  evaluation.timeout = false;
  const env = await setupTestEnvironment();
  const app = new Hono();
  // As the API's own error handler: a thrown error becomes a 500 response.
  app.onError((_err, c) => c.json({ error: 'Internal Server Error' }, 500));
  app.route('/groups', groupRoutes);
  app.route('/devices', legacyGroupRoutes);
  const deviceIds: string[] = [];
  for (const hostname of [`web-${randomUUID().slice(0, 6)}`, `db-${randomUUID().slice(0, 6)}`]) {
    deviceIds.push(await withSystemDbAccessContext(async () => {
      const [row] = await db.insert(devices).values({
        orgId: env.organization.id, siteId: env.site.id, agentId: `agent-${randomUUID()}`, hostname,
        osType: 'windows', osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
      }).returning({ id: devices.id });
      return row!.id;
    }));
  }
  const payload: Omit<TokenPayload, 'type'> = {
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id,
    partnerId: env.partner.id, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  return { env, token: await createAccessToken(payload), app, deviceIds };
}

async function call(f: Fixture, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await f.app.request(path, {
    method,
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
}

function toolAuth(env: TestEnvironment): AuthContext {
  const orgIds = [env.organization.id];
  return {
    principal: { kind: 'user_session' },
    user: { id: env.user.id, email: env.user.email, name: 'Op', isPlatformAdmin: false },
    token: { mfa: true } as AuthContext['token'],
    partnerId: env.partner.id, orgId: env.organization.id, scope: 'organization', accessibleOrgIds: orgIds,
    orgCondition: (col: any) => inArray(col, orgIds),
    canAccessOrg: (id: string) => orgIds.includes(id),
    canAccessSite: () => true,
    aiOrigin: { kind: 'ai_assistant', sessionId: randomUUID() },
  } as unknown as AuthContext;
}

async function runTool(auth: AuthContext, input: Record<string, unknown>): Promise<Record<string, any>> {
  const ctx = buildDbAccessContext({
    scope: auth.scope, orgId: auth.orgId, accessibleOrgIds: auth.accessibleOrgIds ?? [], partnerId: auth.partnerId!, userId: auth.user.id,
  });
  return JSON.parse(await withDbAccessContext(ctx, () => executeTool('manage_groups', input, auth))) as Record<string, any>;
}

async function groupRow(id: string) {
  const [row] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, id)));
  return row;
}

async function memberCount(groupId: string): Promise<number> {
  const rows = await withSystemDbAccessContext(() => db.select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.length;
}

describe('device group save path: a save and its membership commit together', () => {
  runDb('a create whose evaluation fails stores no group', async () => {
    const f = await setup();
    const name = `create ${randomUUID().slice(0, 8)}`;
    evaluation.fail = true;
    const res = await call(f, 'POST', '/groups', { name, type: 'dynamic', filterConditions: WEB_RULE });
    evaluation.fail = false;
    expect(res.status).toBe(500);
    const rows = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(and(eq(deviceGroups.orgId, f.env.organization.id), eq(deviceGroups.name, name))));
    expect(rows).toHaveLength(0);
  });

  runDb('a rule change whose evaluation fails keeps the stored rule, through the API', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: `g ${randomUUID().slice(0, 8)}`, type: 'dynamic', filterConditions: WINDOWS_RULE });
    const id = created.body.data.id as string;
    evaluation.fail = true;
    const res = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: WEB_RULE });
    evaluation.fail = false;
    expect(res.status).toBe(500);
    const row = await groupRow(id);
    expect(row!.filterConditions).toEqual(WINDOWS_RULE);
    expect(row!.filterFieldsUsed).toEqual(['osType']);
    expect(await memberCount(id)).toBe(2);
  });

  runDb('a rule change whose evaluation fails keeps the stored rule, through the assistant', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: `g ${randomUUID().slice(0, 8)}`, type: 'dynamic', filterConditions: WINDOWS_RULE });
    const id = created.body.data.id as string;
    evaluation.fail = true;
    const res = await runTool(toolAuth(f.env), { action: 'update', groupId: id, filterConditions: WEB_RULE });
    evaluation.fail = false;
    expect(res.success).toBeUndefined();
    expect(typeof res.error).toBe('string');
    expect((await groupRow(id))!.filterConditions).toEqual(WINDOWS_RULE);
  });

  runDb('a type change whose evaluation fails keeps the stored type, through the legacy route', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: `g ${randomUUID().slice(0, 8)}`, type: 'static', filterConditions: WEB_RULE });
    const id = created.body.data.id as string;
    evaluation.fail = true;
    const res = await call(f, 'PATCH', `/devices/groups/${id}`, { type: 'dynamic' });
    evaluation.fail = false;
    expect(res.status).toBe(500);
    const row = await groupRow(id);
    expect(row!.type).toBe('static');
    expect(row!.filterFieldsUsed).toEqual([]);
  });

  runDb('a filter that runs out of time answers the timeout response and writes nothing, on create and update', async () => {
    const f = await setup();
    const name = `timeout ${randomUUID().slice(0, 8)}`;
    evaluation.timeout = true;
    const created = await call(f, 'POST', '/groups', { name, type: 'dynamic', filterConditions: WEB_RULE });
    evaluation.timeout = false;
    expect(created.status).toBe(FILTER_PREVIEW_TIMEOUT_STATUS);
    expect(created.body).toEqual(FILTER_PREVIEW_TIMEOUT_BODY);
    const rows = await withSystemDbAccessContext(() => db.select().from(deviceGroups)
      .where(and(eq(deviceGroups.orgId, f.env.organization.id), eq(deviceGroups.name, name))));
    expect(rows).toHaveLength(0);

    const existing = await call(f, 'POST', '/groups', { name: `g ${randomUUID().slice(0, 8)}`, type: 'dynamic', filterConditions: WINDOWS_RULE });
    const id = existing.body.data.id as string;
    evaluation.timeout = true;
    const viaRoute = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: WEB_RULE });
    const viaTool = await runTool(toolAuth(f.env), { action: 'update', groupId: id, filterConditions: WEB_RULE });
    evaluation.timeout = false;
    expect(viaRoute.status).toBe(FILTER_PREVIEW_TIMEOUT_STATUS);
    expect(viaRoute.body).toEqual(FILTER_PREVIEW_TIMEOUT_BODY);
    expect(viaTool.code).toBe(FILTER_PREVIEW_TIMEOUT_BODY.code);
    expect((await groupRow(id))!.filterConditions).toEqual(WINDOWS_RULE);
    expect(await memberCount(id)).toBe(2);

    // The legacy route takes no rule; a type change puts a stored rule into effect.
    const flat = await call(f, 'POST', '/groups', { name: `s ${randomUUID().slice(0, 8)}`, type: 'static' });
    const staticId = flat.body.data.id as string;
    await withSystemDbAccessContext(() => db.update(deviceGroups).set({ filterConditions: WEB_RULE }).where(eq(deviceGroups.id, staticId)));
    evaluation.timeout = true;
    const viaLegacy = await call(f, 'PATCH', `/devices/groups/${staticId}`, { type: 'dynamic' });
    evaluation.timeout = false;
    expect(viaLegacy.status).toBe(FILTER_PREVIEW_TIMEOUT_STATUS);
    expect(viaLegacy.body).toEqual(FILTER_PREVIEW_TIMEOUT_BODY);
    expect((await groupRow(staticId))!.type).toBe('static');
    expect(await memberCount(staticId)).toBe(0);
  });
});
