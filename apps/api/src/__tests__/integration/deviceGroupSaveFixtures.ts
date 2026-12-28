/**
 * Shared fixture for the device group save path integration tests: an org
 * with three devices (two `web-` hosts and one `db-` host), the REST group
 * routes and the legacy `/devices/groups` routes mounted, an MFA token, and
 * the assistant's `manage_groups` tool run under a matching auth context.
 */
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

/** Whether a database is configured; each test file builds its own `it.runIf(HAS_DB)`. */
export const HAS_DB = !!process.env.DATABASE_URL;

export const WEB_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }],
};
export const WINDOWS_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }],
};
export const LONG_PATTERN_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'hostname', operator: 'matches', value: `^${'a'.repeat(260)}$` }],
};
export const BAD_VERSION_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'software.version', operator: 'atLeast', value: { name: '7-Zip', version: 'latest' } }],
};

export interface Fixture {
  env: TestEnvironment;
  token: string;
  auth: AuthContext;
  app: Hono;
  web1: string;
  web2: string;
  db1: string;
}

export async function seedDevice(orgId: string, siteId: string, hostname: string): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(devices).values({
      orgId, siteId, agentId: `agent-${randomUUID()}`, hostname,
      osType: 'windows', osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    }).returning({ id: devices.id });
    return row!.id;
  });
}

export async function mfaToken(env: TestEnvironment): Promise<string> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id,
    partnerId: env.partner.id, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  return createAccessToken(payload);
}

export function toolAuth(env: TestEnvironment, extra: Partial<AuthContext> = {}): AuthContext {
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

export function ctxFor(auth: AuthContext): DbAccessContext {
  return buildDbAccessContext({
    scope: auth.scope, orgId: auth.orgId, accessibleOrgIds: auth.accessibleOrgIds ?? [], partnerId: auth.partnerId!, userId: auth.user.id,
  });
}

export async function runTool(auth: AuthContext, input: Record<string, unknown>): Promise<Record<string, any>> {
  const raw = await withDbAccessContext(ctxFor(auth), () => executeTool('manage_groups', input, auth));
  return JSON.parse(raw) as Record<string, any>;
}

export async function setup(): Promise<Fixture> {
  const env = await setupTestEnvironment();
  const app = new Hono();
  app.route('/groups', groupRoutes);
  app.route('/devices', legacyGroupRoutes);
  const web1 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const web2 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const db1 = await seedDevice(env.organization.id, env.site.id, `db-${randomUUID().slice(0, 6)}`);
  return { env, token: await mfaToken(env), auth: toolAuth(env), app, web1, web2, db1 };
}

export async function call(f: Fixture, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await f.app.request(path, {
    method,
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: { text } };
  }
}

export async function groupRow(id: string) {
  const [row] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, id)));
  return row;
}

/**
 * `confirmReviewChange` for a save that moves `groupIds` into or out of review
 * (#13824 C7), bound to each group's current revision.
 */
export async function confirmReview(groupIds: string[], direction: 'enter' | 'exit') {
  return Promise.all(groupIds.map(async (groupId) => ({ groupId, direction, revision: (await groupRow(groupId))!.filterRevision })));
}

export async function groupByName(orgId: string, name: string) {
  return withSystemDbAccessContext(() => db.select().from(deviceGroups)
    .where(and(eq(deviceGroups.orgId, orgId), eq(deviceGroups.name, name))));
}

export async function members(groupId: string): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() => db
    .select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.map((r) => r.deviceId).sort();
}

export async function removals(groupId: string): Promise<Array<{ deviceId: string; reason: string }>> {
  return withSystemDbAccessContext(() => db
    .select({ deviceId: groupMembershipLog.deviceId, reason: groupMembershipLog.reason })
    .from(groupMembershipLog)
    .where(and(eq(groupMembershipLog.groupId, groupId), eq(groupMembershipLog.action, 'removed'))));
}

export const sorted = (ids: string[]) => [...ids].sort();
export const unique = (prefix: string) => `${prefix} ${randomUUID().slice(0, 8)}`;

export const memberOf = (groupId: string) => ({
  operator: 'AND' as const,
  conditions: [{ field: 'groupId', operator: 'in', value: [groupId] }],
});
