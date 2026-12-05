/**
 * One save path for device groups, against real Postgres as `breeze_app`.
 *
 * The REST group routes (`routes/groups.ts`), the legacy `/devices/groups`
 * routes and the assistant's `manage_groups` create and update all save
 * through `services/deviceGroupSave.ts`. Proven here with the real filter
 * engine, real membership evaluation and forced RLS:
 *
 *   1. The assistant and the API store the same rule metadata (the field
 *      list) and the same members for the same input, on create and update.
 *   2. The two rule kinds the API refuses with 400 (an over-long text-match
 *      pattern, a software version value without a numeric start) are
 *      refused by the assistant too, and nothing is stored.
 *   3. Clearing a rule removes the members the rule added; pinned devices
 *      stay. Converting a dynamic group to static does the same. A static
 *      group keeps its hand-added members when its stored rule is cleared.
 *   4. A type change that puts a stored rule into effect checks that rule,
 *      stores its field list and evaluates it, through both route families.
 *   5. A caller bound to specific devices cannot create a group with a rule.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog } from '../../db/schema';
import { groupRoutes } from '../../routes/groups';
import { groupsRoutes as legacyGroupRoutes } from '../../routes/devices/groups';
import { executeTool } from '../../services/aiTools';
import { buildDbAccessContext, type AuthContext } from '../../middleware/auth';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const WEB_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }],
};
const WINDOWS_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }],
};
const LONG_PATTERN_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'hostname', operator: 'matches', value: `^${'a'.repeat(260)}$` }],
};
const BAD_VERSION_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'software.version', operator: 'atLeast', value: { name: '7-Zip', version: 'latest' } }],
};

interface Fixture {
  env: TestEnvironment;
  token: string;
  auth: AuthContext;
  app: Hono;
  web1: string;
  web2: string;
  db1: string;
}

async function seedDevice(orgId: string, siteId: string, hostname: string): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(devices).values({
      orgId, siteId, agentId: `agent-${randomUUID()}`, hostname,
      osType: 'windows', osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    }).returning({ id: devices.id });
    return row!.id;
  });
}

async function mfaToken(env: TestEnvironment): Promise<string> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id,
    partnerId: env.partner.id, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  return createAccessToken(payload);
}

function toolAuth(env: TestEnvironment, extra: Partial<AuthContext> = {}): AuthContext {
  const orgIds = [env.organization.id];
  return {
    principal: { kind: 'user_session' },
    user: { id: env.user.id, email: env.user.email, name: 'Op', isPlatformAdmin: false },
    token: { mfa: true } as AuthContext['token'],
    partnerId: env.partner.id,
    orgId: env.organization.id,
    scope: 'organization',
    accessibleOrgIds: orgIds,
    orgCondition: (col: any) => inArray(col, orgIds),
    canAccessOrg: (id: string) => orgIds.includes(id),
    canAccessSite: () => true,
    aiOrigin: { kind: 'ai_assistant', sessionId: randomUUID() },
    ...extra,
  } as unknown as AuthContext;
}

function ctxFor(auth: AuthContext): DbAccessContext {
  return buildDbAccessContext({
    scope: auth.scope, orgId: auth.orgId, accessibleOrgIds: auth.accessibleOrgIds ?? [], partnerId: auth.partnerId!, userId: auth.user.id,
  });
}

async function runTool(auth: AuthContext, input: Record<string, unknown>): Promise<Record<string, any>> {
  const raw = await withDbAccessContext(ctxFor(auth), () => executeTool('manage_groups', input, auth));
  return JSON.parse(raw) as Record<string, any>;
}

async function setup(): Promise<Fixture> {
  const env = await setupTestEnvironment();
  const app = new Hono();
  app.route('/groups', groupRoutes);
  app.route('/devices', legacyGroupRoutes);
  const web1 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const web2 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const db1 = await seedDevice(env.organization.id, env.site.id, `db-${randomUUID().slice(0, 6)}`);
  return { env, token: await mfaToken(env), auth: toolAuth(env), app, web1, web2, db1 };
}

async function call(f: Fixture, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await f.app.request(path, {
    method,
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
}

async function groupRow(id: string) {
  const [row] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, id)));
  return row;
}

async function groupByName(orgId: string, name: string) {
  return withSystemDbAccessContext(() => db.select().from(deviceGroups)
    .where(and(eq(deviceGroups.orgId, orgId), eq(deviceGroups.name, name))));
}

async function members(groupId: string): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() => db
    .select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.map((r) => r.deviceId).sort();
}

async function removals(groupId: string): Promise<Array<{ deviceId: string; reason: string }>> {
  return withSystemDbAccessContext(() => db
    .select({ deviceId: groupMembershipLog.deviceId, reason: groupMembershipLog.reason })
    .from(groupMembershipLog)
    .where(and(eq(groupMembershipLog.groupId, groupId), eq(groupMembershipLog.action, 'removed'))));
}

const sorted = (ids: string[]) => [...ids].sort();
const unique = (prefix: string) => `${prefix} ${randomUUID().slice(0, 8)}`;

describe('device group save path: assistant and API parity', () => {
  runDb('a create stores the same field list and members through the assistant as through the API', async () => {
    const f = await setup();
    const viaRoute = await call(f, 'POST', '/groups', { name: unique('route web'), type: 'dynamic', filterConditions: WEB_RULE });
    expect(viaRoute.status).toBe(201);

    const viaTool = await runTool(f.auth, { action: 'create', name: unique('tool web'), type: 'dynamic', filterConditions: WEB_RULE });
    expect(viaTool.error).toBeUndefined();

    const routeRow = await groupRow(viaRoute.body.data.id);
    const toolRow = await groupRow(viaTool.groupId);
    expect(routeRow!.filterFieldsUsed).toEqual(['hostname']);
    expect(toolRow!.filterFieldsUsed).toEqual(routeRow!.filterFieldsUsed);
    expect(await members(routeRow!.id)).toEqual(sorted([f.web1, f.web2]));
    expect(await members(toolRow!.id)).toEqual(await members(routeRow!.id));
  });

  runDb('an update stores the same field list and members through the assistant as through the API', async () => {
    const f = await setup();
    const a = await call(f, 'POST', '/groups', { name: unique('a'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const b = await call(f, 'POST', '/groups', { name: unique('b'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    expect(await members(a.body.data.id)).toEqual(sorted([f.web1, f.web2, f.db1]));

    const viaRoute = await call(f, 'PATCH', `/groups/${a.body.data.id}`, { filterConditions: WEB_RULE });
    expect(viaRoute.status).toBe(200);
    const viaTool = await runTool(f.auth, { action: 'update', groupId: b.body.data.id, filterConditions: WEB_RULE });
    expect(viaTool.error).toBeUndefined();

    const routeRow = await groupRow(a.body.data.id);
    const toolRow = await groupRow(b.body.data.id);
    expect(routeRow!.filterFieldsUsed).toEqual(['hostname']);
    expect(toolRow!.filterFieldsUsed).toEqual(routeRow!.filterFieldsUsed);
    expect(toolRow!.filterConditions).toEqual(routeRow!.filterConditions);
    expect(await members(routeRow!.id)).toEqual(sorted([f.web1, f.web2]));
    expect(await members(toolRow!.id)).toEqual(await members(routeRow!.id));
  });
});

describe('device group save path: rules the API refuses', () => {
  for (const [label, rule, message] of [
    ['an over-long text-match pattern', LONG_PATTERN_RULE, /Regex pattern too long/],
    ['a software version value without a numeric start', BAD_VERSION_RULE, /software\.version version must start with a number/],
  ] as const) {
    runDb(`${label} is refused on create by the API and by the assistant`, async () => {
      const f = await setup();
      const routeName = unique('route bad');
      const viaRoute = await call(f, 'POST', '/groups', { name: routeName, type: 'dynamic', filterConditions: rule });
      expect(viaRoute.status).toBe(400);
      expect(viaRoute.body.error).toBe('Invalid filter conditions');
      expect(viaRoute.body.details.join(' ')).toMatch(message);

      const toolName = unique('tool bad');
      const viaTool = await runTool(f.auth, { action: 'create', name: toolName, type: 'dynamic', filterConditions: rule });
      expect(viaTool.success).toBeUndefined();
      expect(viaTool.error).toBe('Invalid filter conditions');
      expect((viaTool.details as string[]).join(' ')).toMatch(message);

      expect(await groupByName(f.env.organization.id, routeName)).toHaveLength(0);
      expect(await groupByName(f.env.organization.id, toolName)).toHaveLength(0);
    });

    runDb(`${label} is refused on update by the API and by the assistant`, async () => {
      const f = await setup();
      const group = await call(f, 'POST', '/groups', { name: unique('g'), type: 'dynamic', filterConditions: WEB_RULE });
      const id = group.body.data.id as string;

      const viaRoute = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: rule });
      expect(viaRoute.status).toBe(400);
      const viaTool = await runTool(f.auth, { action: 'update', groupId: id, filterConditions: rule });
      expect(viaTool.error).toBe('Invalid filter conditions');
      expect((viaTool.details as string[]).join(' ')).toMatch(message);

      const row = await groupRow(id);
      expect(row!.filterConditions).toEqual(WEB_RULE);
      expect(row!.filterFieldsUsed).toEqual(['hostname']);
    });
  }
});

describe('device group save path: clearing a rule', () => {
  async function dynamicGroupWithPins(f: Fixture): Promise<string> {
    const group = await call(f, 'POST', '/groups', { name: unique('pins'), type: 'dynamic', filterConditions: WEB_RULE });
    const id = group.body.data.id as string;
    expect(await members(id)).toEqual(sorted([f.web1, f.web2]));
    // web1 matched the rule and is now pinned; db1 never matched and is pinned.
    expect((await call(f, 'POST', `/groups/${id}/devices/${f.web1}/pin`)).status).toBe(201);
    expect((await call(f, 'POST', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(201);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2, f.db1]));
    return id;
  }

  runDb('through the API removes the members the rule added and keeps pinned devices', async () => {
    const f = await setup();
    const id = await dynamicGroupWithPins(f);

    const res = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: null });
    expect(res.status).toBe(200);
    expect(res.body.data.filterFieldsUsed).toEqual([]);
    expect(res.body.data.deviceCount).toBe(2);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
    expect(await removals(id)).toEqual([{ deviceId: f.web2, reason: 'filter_unmatch' }]);
  });

  runDb('through the assistant removes the members the rule added and keeps pinned devices', async () => {
    const f = await setup();
    const id = await dynamicGroupWithPins(f);

    const res = await runTool(f.auth, { action: 'update', groupId: id, filterConditions: null });
    expect(res.error).toBeUndefined();
    const row = await groupRow(id);
    expect(row!.filterConditions).toBeNull();
    expect(row!.filterFieldsUsed).toEqual([]);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
    expect(await removals(id)).toEqual([{ deviceId: f.web2, reason: 'filter_unmatch' }]);
  });

  runDb('converting a dynamic group to static keeps only its pinned devices', async () => {
    const f = await setup();
    const id = await dynamicGroupWithPins(f);

    const res = await call(f, 'PATCH', `/groups/${id}`, { type: 'static', filterConditions: null });
    expect(res.status).toBe(200);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
  });

  runDb('a static group keeps its hand-added members when its stored rule is cleared', async () => {
    const f = await setup();
    const group = await call(f, 'POST', '/groups', {
      name: unique('static'), type: 'static', filterConditions: WEB_RULE, deviceIds: [f.web1, f.db1],
    });
    expect(group.status).toBe(201);
    const id = group.body.data.id as string;

    const res = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: null });
    expect(res.status).toBe(200);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
  });
});

describe('device group save path: type changes', () => {
  async function staticGroupWithStoredRule(f: Fixture, rule: unknown): Promise<string> {
    const group = await call(f, 'POST', '/groups', {
      name: unique('dormant'), type: 'static', filterConditions: rule, deviceIds: [f.db1],
    });
    expect(group.status).toBe(201);
    return group.body.data.id as string;
  }

  runDb('a static group made dynamic through the API evaluates its stored rule and stores its fields', async () => {
    const f = await setup();
    const id = await staticGroupWithStoredRule(f, WEB_RULE);

    const res = await call(f, 'PATCH', `/groups/${id}`, { type: 'dynamic' });
    expect(res.status).toBe(200);
    expect(res.body.data.filterFieldsUsed).toEqual(['hostname']);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2]));
  });

  runDb('a type change refuses a stored rule the save path would refuse', async () => {
    const f = await setup();
    const id = await staticGroupWithStoredRule(f, LONG_PATTERN_RULE);

    const res = await call(f, 'PATCH', `/groups/${id}`, { type: 'dynamic' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid filter conditions');
    expect((await groupRow(id))!.type).toBe('static');
    expect(await members(id)).toEqual([f.db1]);
  });

  runDb('the legacy route keeps the same invariants for a type change', async () => {
    const f = await setup();
    const id = await staticGroupWithStoredRule(f, WEB_RULE);

    const toDynamic = await call(f, 'PATCH', `/devices/groups/${id}`, { type: 'dynamic' });
    expect(toDynamic.status).toBe(200);
    expect(toDynamic.body.filterFieldsUsed).toEqual(['hostname']);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2]));

    expect((await call(f, 'POST', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(201);
    const toStatic = await call(f, 'PATCH', `/devices/groups/${id}`, { type: 'static' });
    expect(toStatic.status).toBe(200);
    expect(await members(id)).toEqual([f.db1]);

    const refused = await staticGroupWithStoredRule(f, LONG_PATTERN_RULE);
    const res = await call(f, 'PATCH', `/devices/groups/${refused}`, { type: 'dynamic' });
    expect(res.status).toBe(400);
    expect((await groupRow(refused))!.type).toBe('static');
  });
});

describe('device group save path: caller scope', () => {
  runDb('a caller bound to specific devices cannot create a group with a rule', async () => {
    const f = await setup();
    const bound = toolAuth(f.env, { allowedDeviceIds: [f.web1] } as Partial<AuthContext>);
    const name = unique('bound');
    const res = await runTool(bound, { action: 'create', name, type: 'dynamic', filterConditions: WEB_RULE });
    expect(res.success).toBeUndefined();
    expect(typeof res.error).toBe('string');
    expect(await groupByName(f.env.organization.id, name)).toHaveLength(0);
  });
});

const memberOf = (groupId: string) => ({
  operator: 'AND' as const,
  conditions: [{ field: 'groupId', operator: 'in', value: [groupId] }],
});

describe('device group save path: groups that reference the saved group', () => {
  runDb('a group whose rule is membership of another follows that group\'s rule change and rule clear', async () => {
    const f = await setup();
    const child = await call(f, 'POST', '/groups', { name: unique('child'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const parent = await call(f, 'POST', '/groups', { name: unique('parent'), type: 'dynamic', filterConditions: memberOf(child.body.data.id) });
    expect(await members(parent.body.data.id)).toEqual(sorted([f.web1, f.web2, f.db1]));

    expect((await call(f, 'PATCH', `/groups/${child.body.data.id}`, { filterConditions: WEB_RULE })).status).toBe(200);
    expect(await members(parent.body.data.id)).toEqual(sorted([f.web1, f.web2]));

    const cleared = await runTool(f.auth, { action: 'update', groupId: child.body.data.id, filterConditions: null });
    expect(cleared.error).toBeUndefined();
    expect(await members(parent.body.data.id)).toEqual([]);
  });

  runDb('a two-level chain follows a change at the bottom', async () => {
    const f = await setup();
    const child = await call(f, 'POST', '/groups', { name: unique('child'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const parent = await call(f, 'POST', '/groups', { name: unique('parent'), type: 'dynamic', filterConditions: memberOf(child.body.data.id) });
    const grandparent = await call(f, 'POST', '/groups', { name: unique('grandparent'), type: 'dynamic', filterConditions: memberOf(parent.body.data.id) });
    expect(await members(grandparent.body.data.id)).toEqual(sorted([f.web1, f.web2, f.db1]));

    const viaTool = await runTool(f.auth, { action: 'update', groupId: child.body.data.id, filterConditions: WEB_RULE });
    expect(viaTool.error).toBeUndefined();
    expect(await members(parent.body.data.id)).toEqual(sorted([f.web1, f.web2]));
    expect(await members(grandparent.body.data.id)).toEqual(sorted([f.web1, f.web2]));

    // A type change on the bottom group reaches the chain too.
    expect((await call(f, 'PATCH', `/devices/groups/${child.body.data.id}`, { type: 'static' })).status).toBe(200);
    expect(await members(grandparent.body.data.id)).toEqual([]);
  });

  runDb('a stored reference cycle among the referencing groups does not stop the save', async () => {
    const f = await setup();
    const child = await call(f, 'POST', '/groups', { name: unique('child'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const a = await call(f, 'POST', '/groups', { name: unique('a'), type: 'dynamic', filterConditions: memberOf(child.body.data.id) });
    const b = await call(f, 'POST', '/groups', { name: unique('b'), type: 'dynamic', filterConditions: memberOf(a.body.data.id) });
    // A cycle the save path refuses, written directly as older data may hold one.
    await withSystemDbAccessContext(() => db.update(deviceGroups).set({
      filterConditions: { operator: 'OR', conditions: [
        { field: 'groupId', operator: 'in', value: [child.body.data.id] },
        { field: 'groupId', operator: 'in', value: [b.body.data.id] },
      ] },
    }).where(eq(deviceGroups.id, a.body.data.id)));

    const res = await call(f, 'PATCH', `/groups/${child.body.data.id}`, { filterConditions: WEB_RULE });
    expect(res.status).toBe(200);
    expect(await members(b.body.data.id)).toEqual(await members(a.body.data.id));
  }, 30_000);
});
